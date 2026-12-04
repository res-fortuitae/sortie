import { describe, expect, test } from "bun:test";
import { layerIdempotencyMemory } from "../src/index.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { CLAIM_LEASE_MS, IDEMPOTENCY_TTL_MS, IdempotencyStore } from "@sortie/core";

const layer = layerIdempotencyMemory.pipe(Layer.provideMerge(TestClock.layer()));
const run = <A, E>(effect: Effect.Effect<A, E, IdempotencyStore>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer)));

const request = { scope: "http:board", key: "k", bodyHash: "h" };
const ref = (claimId: number) => ({ scope: request.scope, key: request.key, claimId });

describe("IdempotencyStore", () => {
  test("of concurrent claims exactly one wins, and repeats replay its answer", () =>
    run(
      Effect.gen(function* () {
        const store = yield* IdempotencyStore;
        const claims = yield* Effect.all(Array.from({ length: 5 }, () => store.claim(request)), {
          concurrency: "unbounded",
        });
        expect(claims.map((claim) => claim._tag).sort()).toEqual([
          "Claimed",
          "InProgress",
          "InProgress",
          "InProgress",
          "InProgress",
        ]);
        expect(yield* store.complete(ref(1), { sessionId: "ses_1" })).toBe(true);
        expect(yield* store.claim(request)).toEqual({ _tag: "Replay", result: { sessionId: "ses_1" } });
        expect(yield* store.complete(ref(1), "again")).toBe(false);
      }),
    ));

  test("a forgotten key is claimed again; whoever held it before has lost it", () =>
    run(
      Effect.gen(function* () {
        const store = yield* IdempotencyStore;
        yield* store.claim(request);
        expect(yield* store.complete(ref(1), "done")).toBe(true);
        yield* store.forget(request);
        yield* store.forget({ ...request, key: "never seen" });
        expect(yield* store.claim(request)).toEqual({ _tag: "Claimed", claimId: 2 });
        expect(yield* store.complete(ref(1), "late")).toBe(false);
      }),
    ));

  test("the same key with another body is refused; scopes and odd keys do not mix", () =>
    run(
      Effect.gen(function* () {
        const store = yield* IdempotencyStore;
        yield* store.claim(request);
        const error = yield* Effect.flip(store.claim({ ...request, bodyHash: "other" }));
        expect(error._tag).toBe("IdempotencyKeyReused");
        expect((yield* store.claim({ ...request, scope: "http" }))._tag).toBe("Claimed");
        expect((yield* store.claim({ scope: "a/b", key: "c", bodyHash: "h" }))._tag).toBe("Claimed");
        expect((yield* store.claim({ scope: "a", key: "b/c", bodyHash: "h" }))._tag).toBe("Claimed");
      }),
    ));

  test("a dead owner's claim is taken over, and it cannot complete any more", () =>
    run(
      Effect.gen(function* () {
        const store = yield* IdempotencyStore;
        yield* store.claim(request);
        yield* TestClock.adjust(CLAIM_LEASE_MS);
        expect(yield* store.claim(request)).toEqual({ _tag: "Claimed", claimId: 2 });
        expect(yield* store.complete(ref(1), "late")).toBe(false);
        expect(yield* store.complete(ref(2), "ok")).toBe(true);
      }),
    ));

  test("a released claim is free at once; entries expire after a day", () =>
    run(
      Effect.gen(function* () {
        const store = yield* IdempotencyStore;
        yield* TestClock.setTime(1_700_000_000_000);
        yield* store.claim(request);
        yield* store.release(ref(1));
        expect((yield* store.claim(request))._tag).toBe("Claimed");
        expect(yield* store.expire).toBe(0);
        yield* TestClock.adjust(IDEMPOTENCY_TTL_MS);
        expect(yield* store.expire).toBe(1);
      }),
    ));
});
