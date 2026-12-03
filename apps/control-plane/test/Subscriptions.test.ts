import * as Cloudflare from "@alchemy.run/cloudflare";
import { type Integration, Integrations, layerIds, makeIntegrations, type Reporter, SandboxProvider, type SessionStarted } from "@sortie/core";
import { SessionSweeps } from "@sortie/session";
import { layerSandboxProviderTest } from "@sortie/testing";
import { expect, test } from "bun:test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { BoatKey } from "../src/BoatKey.ts";
import { BootstrapCredentials } from "../src/Config.ts";
import { QueuedEvent } from "../src/EventSpool.ts";
import { layerOwnerStore, layerOwnerStores } from "../src/OwnerStores.ts";
import { ObjectUnreachable } from "../src/Rpc.ts";
import { subscribe } from "../src/Subscriptions.ts";
import { layerKey, layerSessionsOf, layerTenantsMemory } from "./Harness.ts";

type Process = (stream: Stream.Stream<Cloudflare.Queues.Message>) => Effect.Effect<void, unknown>;

const started: SessionStarted = {
  _tag: "SessionStarted",
  source: "app",
  tenantId: "t",
  externalSessionId: "s",
  requester: { id: "u" },
  task: { title: "T", body: "B" },
  hints: {},
  meta: {},
};
const body = Schema.encodeSync(QueuedEvent)({ _tag: "Inline", message: { origin: "", event: started }, claims: [] });

// Only their identity is used.
const events = { LogicalId: "events" } as unknown as Cloudflare.Queues.Queue;
const dead = { LogicalId: "dead" } as unknown as Cloudflare.Queues.Queue;

const declared = Effect.gen(function* () {
  const down = yield* Ref.make(true);
  const reached = yield* Ref.make<ReadonlyArray<string>>([]);
  const note = (what: string) => Ref.update(reached, (all) => [...all, what]);
  const reporter: Reporter = { thought: note, action: note, response: note, error: note, requestAuth: ({ body }) => note(body), addLink: ({ url }) => note(url) };
  const app: Integration = { id: "app", decode: () => Effect.succeed([]), acknowledge: () => Effect.void, reporter: () => reporter };
  const unreachable = new ObjectUnreachable({ object: "session", method: "status" });
  const services = Layer.mergeAll(
    layerOwnerStores.pipe(
      Layer.provide(layerOwnerStore),
      Layer.provide(layerTenantsMemory),
      Layer.provide(
        Layer.mergeAll(
          layerKey,
          layerIds.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Layer.succeed(BootstrapCredentials, { claudeToken: Option.none(), mcpSecrets: {} }),
        ),
      ),
    ),
    Layer.effect(
      SandboxProvider,
      Effect.map(SandboxProvider, (provider) => ({ ...provider, list: Effect.as(note("swept"), []) })),
    ).pipe(Layer.provide(layerSandboxProviderTest)),
    Layer.succeed(SessionSweeps, { sweep: () => Effect.void }),
    Layer.succeed(BoatKey, { expiresAt: Option.none() }),
    Layer.succeed(Integrations, makeIntegrations([app])),
    layerSessionsOf(() => ({
      status: () => Effect.flatMap(Ref.get(down), (is) => (is ? Effect.fail(unreachable) : Effect.succeed(null))),
      start: () => Effect.as(note("started"), { _tag: "Rejected", code: "unknown_agent", message: "refused" } as const),
    })),
  );
  const queues: Array<{ queue: Cloudflare.Queues.Queue; props: Cloudflare.Queues.MessagesProps; process: Process }> = [];
  const crons: Array<{ expression: string; process: Effect.Effect<void, unknown> }> = [];
  yield* subscribe({ events, dead, services: Effect.succeed(yield* Layer.build(services)) }).pipe(
    Effect.provideService(Cloudflare.Queues.EventSource, (queue, props, process) =>
      Effect.sync(() => void queues.push({ queue, props, process: process as Process })),
    ),
    Effect.provideService(Cloudflare.Workers.CronEventSource, (expression, process) =>
      Effect.sync(() => void crons.push({ expression, process: process({} as never) as Effect.Effect<void, unknown> })),
    ),
  );
  /** Delivered once; the delays asked for. */
  const deliver = (process: Process, attempts: number) =>
    Effect.gen(function* () {
      const delays: Array<number | undefined> = [];
      const message = { body, attempts, retry: (options?: { delaySeconds?: number }) => void delays.push(options?.delaySeconds) };
      const result = yield* Effect.exit(process(Stream.make(message as unknown as Cloudflare.Queues.Message)));
      return { delays, ok: result._tag === "Success" };
    });
  return { queues, crons, deliver, down, reached: Ref.get(reached) };
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(TestClock.layer())));

test("both queues are consumed, one message at a time, and the first gives up to the second", () =>
  run(
    Effect.gen(function* () {
      const { queues } = yield* declared;
      expect(queues.map(({ queue, props }) => ({ queue: queue.LogicalId, ...props, deadLetterQueue: props.deadLetterQueue === dead }))).toEqual([
        { queue: "events", batchSize: 1, maxRetries: 12, deadLetterQueue: true },
        { queue: "dead", batchSize: 1, maxRetries: 50, retryDelay: "2 minutes", deadLetterQueue: false },
      ]);
      // Dead letters outlast an outage of an hour.
      const { maxRetries = 0, retryDelay = 0 } = queues[1]?.props ?? {};
      expect(maxRetries * Duration.toMillis(retryDelay)).toBeGreaterThan(60 * 60 * 1000);
    }),
  ));

test("an event that fails is retried with its own delay; one that arrives is not", () =>
  run(
    Effect.gen(function* () {
      const { queues, deliver, down, reached } = yield* declared;
      const consumer = queues[0]!.process;
      expect(yield* deliver(consumer, 1)).toEqual({ delays: [5], ok: true });
      expect(yield* deliver(consumer, 4)).toEqual({ delays: [40], ok: true });
      expect(yield* reached).toEqual([]);
      yield* Ref.set(down, false);
      expect(yield* deliver(consumer, 5)).toEqual({ delays: [], ok: true });
      expect(yield* reached).toEqual(["started", "refused"]);
    }),
  ));

test("a dead letter is told to its thread, and never started", () =>
  run(
    Effect.gen(function* () {
      const { queues, deliver, reached } = yield* declared;
      expect(yield* deliver(queues[1]!.process, 1)).toEqual({ delays: [], ok: true });
      expect(yield* reached).toEqual([expect.stringContaining("could not start this session")]);
    }),
  ));

test("the cron sweeps every five minutes", () =>
  run(
    Effect.gen(function* () {
      const { crons, reached } = yield* declared;
      expect(crons.map(({ expression }) => expression)).toEqual(["*/5 * * * *"]);
      yield* crons[0]!.process;
      expect(yield* reached).toEqual(["swept"]);
    }),
  ));
