import {
  AgentRegistry,
  type AgentBundle,
  CredentialCooldowns,
  CredentialVault,
  IdempotencyStore,
  Ids,
  Limits,
  makeCredentialCooldowns,
  makeCredentialVault,
  makeIdempotencyStore,
  makeSandboxLedger,
  makeSessionSlots,
  PullRequests,
  type EnsurePullRequest,
  type PullRequestRef,
  type RescueRef,
  rescueKey,
  RescueInterrupted,
  RescueNotFound,
  RescueStore,
  RescueTooLarge,
  RunnerChannel,
  type CommandFrame,
  SandboxLedger,
  SessionSlots,
  UnknownAgent,
  type VaultOptions,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { makeMemoryStore } from "./Memory.ts";

/** `ses_00000001`, `dlv_00000002`, `tok_00000003`: one counter, so order is visible. */
export const layerIdsTest: Layer.Layer<Ids> = Layer.effect(
  Ids,
  Effect.gen(function* () {
    const counter = yield* Ref.make(0);
    const next = (prefix: string) =>
      Ref.updateAndGet(counter, (n) => n + 1).pipe(Effect.map((n) => `${prefix}_${String(n).padStart(8, "0")}`));
    return Ids.of({
      sessionId: next("ses"),
      deliveryId: next("dlv"),
      sessionToken: next("tok").pipe(Effect.map((token) => Redacted.make(token))),
    });
  }),
);

export const layerIdempotencyMemory: Layer.Layer<IdempotencyStore> = Layer.effect(
  IdempotencyStore,
  Effect.map(makeMemoryStore, makeIdempotencyStore),
);

export const layerCredentialVaultMemory = (options: Partial<VaultOptions> = {}): Layer.Layer<CredentialVault> =>
  Layer.effect(
    CredentialVault,
    Effect.map(makeMemoryStore, (store) =>
      makeCredentialVault(store, {
        encryptionKey: Redacted.make("test-encryption-key"),
        bootstrapClaudeToken: Option.none(),
        bootstrapMcpSecrets: {},
        ...options,
      }),
    ),
  );

export const layerCredentialCooldownsMemory: Layer.Layer<CredentialCooldowns> = Layer.effect(
  CredentialCooldowns,
  Effect.map(makeMemoryStore, makeCredentialCooldowns),
);

export const layerRescueMemory = (maxBytes: number = Limits.maxRescueBytes): Layer.Layer<RescueStore> =>
  Layer.effect(
    RescueStore,
    Effect.gen(function* () {
      const objects = yield* Ref.make<ReadonlyMap<string, Uint8Array>>(new Map());
      const ofSession = (sessionKey: string) => (key: string) => key.startsWith(`rescue/${sessionKey}/`);
      return RescueStore.of({
        put: ({ sessionKey, kind, headSha, id, bytes, data }) =>
          Effect.gen(function* () {
            if (bytes > maxBytes) return yield* new RescueTooLarge({ bytes, maxBytes });
            const parts = yield* Stream.runCollect(data);
            const stored = new Uint8Array(parts.flatMap((part) => [...part]));
            if (stored.byteLength !== bytes) return yield* new RescueInterrupted({ reason: "length" });
            const key = rescueKey(sessionKey, kind, id);
            const ref: RescueRef = { kind, key, bytes, headSha };
            yield* Ref.update(objects, (map) => new Map(map).set(key, stored));
            return ref;
          }),
        get: (key) =>
          Ref.get(objects).pipe(
            Effect.flatMap((map) => {
              const data = map.get(key);
              return data
                ? Effect.succeed({ bytes: data.byteLength, data: Stream.make(data.slice()) })
                : Effect.fail(new RescueNotFound({ key }));
            }),
          ),
        list: (sessionKey) =>
          Ref.get(objects).pipe(Effect.map((map) => Array.from(map.keys()).filter(ofSession(sessionKey)).sort())),
        removeSession: (sessionKey) =>
          Ref.update(objects, (map) => new Map(Array.from(map).filter(([key]) => !ofSession(sessionKey)(key)))),
      });
    }),
  );

export const layerSessionSlotsMemory = (max: number = Limits.maxConcurrentSessionsPerTenant): Layer.Layer<SessionSlots> =>
  Layer.effect(
    SessionSlots,
    Effect.map(makeMemoryStore, (store) => makeSessionSlots(store, max)),
  );

export const layerSandboxLedgerMemory: Layer.Layer<SandboxLedger> = Layer.effect(
  SandboxLedger,
  Effect.map(makeMemoryStore, makeSandboxLedger),
);

/** Controls the fake runner connection and records what the engine sent. */
export class TestRunnerChannel extends Context.Service<
  TestRunnerChannel,
  {
    readonly setConnected: (connected: boolean) => Effect.Effect<void>;
    readonly sent: Effect.Effect<ReadonlyArray<CommandFrame>>;
    readonly acked: Effect.Effect<ReadonlyArray<number>>;
    readonly closed: Effect.Effect<ReadonlyArray<string>>;
  }
>()("@sortie/testing/TestRunnerChannel") {}

export const layerRunnerChannelTest: Layer.Layer<RunnerChannel | TestRunnerChannel> = Layer.effectContext(
  Effect.gen(function* () {
    const connected = yield* Ref.make(false);
    const sent = yield* Ref.make<ReadonlyArray<CommandFrame>>([]);
    const acked = yield* Ref.make<ReadonlyArray<number>>([]);
    const closed = yield* Ref.make<ReadonlyArray<string>>([]);
    return Context.make(RunnerChannel, {
      send: (frame) =>
        Ref.get(connected).pipe(
          Effect.tap((up) => (up ? Ref.update(sent, (all) => [...all, frame]) : Effect.void)),
        ),
      ack: (seq) => Ref.update(acked, (all) => [...all, seq]),
      connected: Ref.get(connected),
      close: (reason) =>
        Effect.andThen(Ref.set(connected, false), Ref.update(closed, (all) => [...all, reason])),
    }).pipe(
      Context.add(TestRunnerChannel, {
        setConnected: (up) => Ref.set(connected, up),
        sent: Ref.get(sent),
        acked: Ref.get(acked),
        closed: Ref.get(closed),
      }),
    );
  }),
);

/** One pull request per `owner/name#branch`, numbered from 1. */
export const layerPullRequestsMemory: Layer.Layer<PullRequests> = Layer.effect(
  PullRequests,
  Effect.gen(function* () {
    const open = yield* Ref.make<ReadonlyMap<string, PullRequestRef>>(new Map());
    return PullRequests.of({
      ensure: ({ repo, branch }: EnsurePullRequest) =>
        Ref.modify(open, (map): readonly [PullRequestRef, ReadonlyMap<string, PullRequestRef>] => {
          const key = `${repo.owner}/${repo.name}#${branch}`;
          const existing = map.get(key);
          if (existing) return [{ ...existing, origin: "existing" }, map];
          const number = map.size + 1;
          const created: PullRequestRef = { number, url: `https://github.test/${repo.owner}/${repo.name}/pull/${number}`, draft: false };
          return [{ ...created, origin: "created" }, new Map(map).set(key, created)];
        }),
    });
  }),
);

/** The first bundle is the default agent. */
export const layerAgentRegistryTest = (
  bundles: readonly [AgentBundle, ...ReadonlyArray<AgentBundle>],
): Layer.Layer<AgentRegistry> =>
  Layer.succeed(AgentRegistry, {
    get: (name) => {
      const bundle = bundles.find((candidate) => candidate.spec.name === name);
      return bundle
        ? Effect.succeed(bundle)
        : Effect.fail(new UnknownAgent({ agent: name, known: bundles.map((other) => other.spec.name) }));
    },
    defaultAgent: bundles[0].spec.name,
    list: bundles.map(({ spec }) => ({
      name: spec.name,
      description: spec.description,
      environment: spec.environment,
    })),
  });
