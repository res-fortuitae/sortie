import { CredentialVault, DurableStore, IdempotencyStore, layerIds, Limits, SandboxLedger, SandboxProvider, SessionKey, SessionSlots } from "@sortie/core";
import { SessionSweeps } from "@sortie/session";
import { layerSandboxProviderTest } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { BoatKey, boatKeyWarning, parseExpiry } from "../src/BoatKey.ts";
import { BootstrapCredentials } from "../src/Config.ts";
import { everyFewMinutes } from "../src/Cron.ts";
import { EventSpool, MAX_INLINE_BYTES, SPOOL_TTL_MS } from "../src/EventSpool.ts";
import { LlmUsage, USAGE_TTL_MS } from "../src/LlmUsage.ts";
import { layerOwnerStore, layerOwnerStores, OwnerStore } from "../src/OwnerStores.ts";
import { PENDING_TTL_MS, PendingStarts } from "../src/PendingStarts.ts";
import { layerKey, layerTenantsMemory } from "./Harness.ts";

const DAY = 86_400_000;
const key = SessionKey.make("app_-t_-s");
type Service = CredentialVault | EventSpool | IdempotencyStore | LlmUsage | OwnerStore | PendingStarts | SandboxLedger | SandboxProvider | SessionSlots;

const run = <A, E>(effect: Effect.Effect<A, E, Service | BoatKey | SessionSweeps>, expiresAt?: number) => {
  const logs: Array<string> = [];
  const logger = Logger.make(({ message }) => void logs.push(String(message)));
  const stores = layerOwnerStores.pipe(
    Layer.provideMerge(layerOwnerStore),
    Layer.provide(layerTenantsMemory),
    Layer.provide(
      Layer.mergeAll(
        layerKey,
        layerIds.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
        Layer.succeed(BootstrapCredentials, { claudeToken: Option.none(), mcpSecrets: {} }),
      ),
    ),
  );
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          stores,
          layerSandboxProviderTest,
          Layer.succeed(SessionSweeps, { sweep: () => Effect.void }),
          Layer.succeed(BoatKey, { expiresAt: Option.fromNullishOr(expiresAt) }),
        ),
      ),
      Effect.provide(Logger.layer([logger])),
      Effect.provide(TestClock.layer()),
      Effect.map((value) => ({ value, logs })),
    ),
  );
};

/** Keys left in the owner's store. */
const left = Effect.flatMap(OwnerStore, (store) => store.list(DurableStore.storeFamily("", Schema.Unknown))).pipe(
  Effect.map((all) => all.map(({ suffix }) => suffix.split(":")[0])),
);

describe("the cron", () => {
  test("sweeps, and forgets what expired, each in its time", () =>
    run(
      Effect.gen(function* () {
        yield* (yield* PendingStarts).note(key, "m");
        yield* (yield* LlmUsage).add(key, 1);
        const body = "x".repeat(MAX_INLINE_BYTES);
        yield* (yield* EventSpool).pack(
          { origin: "", event: { _tag: "UserPrompted", source: "app", tenantId: "t", externalSessionId: "s", author: { id: "u" }, body } },
          [],
        );
        yield* everyFewMinutes;
        expect(yield* left).toEqual(["llm", "pending-start", "queued"]);
        yield* TestClock.adjust(PENDING_TTL_MS);
        yield* everyFewMinutes;
        expect(yield* left).toEqual(["llm", "queued"]);
        yield* TestClock.adjust(SPOOL_TTL_MS);
        yield* everyFewMinutes;
        expect(yield* left).toEqual(["llm"]);
        yield* TestClock.adjust(USAGE_TTL_MS);
        yield* everyFewMinutes;
        expect(yield* left).toEqual([]);
      }),
    ).then(({ logs }) => expect(logs.filter((log) => log.startsWith("sweeper: 0 registered")).length).toBe(4)));

  test("one part that fails stops no other, and is logged", async () => {
    const { logs } = await run(
      Effect.gen(function* () {
        const pending = yield* PendingStarts;
        yield* pending.note(key, "m");
        yield* TestClock.adjust(PENDING_TTL_MS);
        const broken = yield* Ref.make(0);
        yield* everyFewMinutes.pipe(
          Effect.provideService(SandboxLedger, {
            ...(yield* SandboxLedger),
            entries: Ref.update(broken, (n) => n + 1).pipe(Effect.andThen(Effect.die(new Error("ledger bug")))),
          }),
        );
        expect(yield* Ref.get(broken)).toBe(1);
        expect(yield* left).toEqual([]);
      }),
    );
    expect(logs.join("\n")).toContain("sweeper: sandboxes failed");
  });

  test("warns of a Boat key about to expire", async () => {
    expect((await run(everyFewMinutes, 5 * DAY)).logs.join()).toContain("Boat key expires on 1970-01-06");
    expect((await run(everyFewMinutes, 50 * DAY)).logs.join()).not.toContain("Boat key");
    expect(boatKeyWarning(Option.none(), 0)).toBeNull();
    expect(parseExpiry("1970-01-02T00:00:00Z")).toEqual(Option.some(DAY));
    expect(parseExpiry("")).toEqual(Option.none());
    expect(parseExpiry(undefined)).toEqual(Option.none());
  });
});

test("the deployment has no more slots than its limit", () =>
  run(
    Effect.gen(function* () {
      const slots = yield* SessionSlots;
      const keys = Array.from({ length: Limits.maxConcurrentSessionsPerTenant }, (_, i) => SessionKey.make(`s${i}`));
      yield* Effect.forEach(keys, slots.acquire);
      expect(yield* Effect.flip(slots.acquire(SessionKey.make("more")))).toMatchObject({
        _tag: "NoSessionSlot",
        max: Limits.maxConcurrentSessionsPerTenant,
      });
    }),
  ));
