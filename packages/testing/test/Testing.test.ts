import { describe, expect, test } from "bun:test";
import {
  isRetryableSandboxError,
  RescueStore,
  SandboxNoCapacity,
  SandboxProvider,
  SandboxRejected,
  SandboxUnavailable,
  SessionSlots,
  DurableStore,
  sessionKey,
} from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  layerRescueMemory,
  layerSandboxProviderTest,
  layerSessionSlotsMemory,
  makeMemoryStore,
  makeStartRequest,
  TestSandboxes,
  testSessionKey,
} from "../src/index.ts";

const options = { idempotencyKey: "s:1", sessionKey: testSessionKey, environmentId: "sample", autoStopSeconds: 60 };
const run = <A, E>(effect: Effect.Effect<A, E, SandboxProvider | TestSandboxes>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layerSandboxProviderTest)));

describe("in-memory SandboxProvider", () => {
  test("a create whose response was lost is found again by its key", () =>
    run(
      Effect.gen(function* () {
        const provider = yield* SandboxProvider;
        const control = yield* TestSandboxes;
        yield* control.loseCreates(new SandboxUnavailable({ operation: "create", message: "reset" }));
        const error = yield* Effect.flip(provider.create(options));
        expect(isRetryableSandboxError(error)).toBe(true);
        const sandbox = yield* provider.create(options);
        expect(yield* provider.list).toEqual([sandbox]);
        const reused = yield* Effect.flip(provider.create({ ...options, environmentId: "docs" }));
        expect(reused).toBeInstanceOf(SandboxRejected);
        expect(isRetryableSandboxError(reused)).toBe(false);
      }),
    ));

  test("scripted failures run in order and create nothing", () =>
    run(
      Effect.gen(function* () {
        const provider = yield* SandboxProvider;
        const control = yield* TestSandboxes;
        yield* control.failCreates(new SandboxNoCapacity({ message: "full" }));
        expect((yield* Effect.flip(provider.create(options)))._tag).toBe("SandboxNoCapacity");
        expect(yield* provider.list).toEqual([]);
        expect((yield* provider.create(options)).state).toBe("ready");
      }),
    ));

  test("the runner starts once, and only when the sandbox is ready", () =>
    run(
      Effect.gen(function* () {
        const provider = yield* SandboxProvider;
        const control = yield* TestSandboxes;
        yield* control.setInitialState("starting");
        const { sandboxId } = yield* provider.create(options);
        const start = provider.startRunner({ sandboxId, environmentId: "sample", request: makeStartRequest() });
        expect((yield* Effect.flip(start))._tag).toBe("SandboxNotReady");
        yield* control.setState(sandboxId, "ready");
        yield* start;
        yield* start;
        expect(yield* control.started).toHaveLength(1);
      }),
    ));

  test("deletion is idempotent and its operation completes later", () =>
    run(
      Effect.gen(function* () {
        const provider = yield* SandboxProvider;
        const control = yield* TestSandboxes;
        const { sandboxId } = yield* provider.create(options);
        const deletion = yield* provider.terminate(sandboxId);
        expect(yield* provider.deletionStatus(deletion)).toBe("pending");
        expect((yield* provider.terminate(sandboxId)).operationId).toBeNull();
        expect((yield* Effect.flip(provider.get(sandboxId)))._tag).toBe("SandboxNotFound");
        yield* control.completeDeletions;
        expect(yield* provider.deletionStatus(deletion)).toBe("completed");
        // A late retry of the create must not resurrect it.
        expect((yield* provider.create(options)).state).toBe("gone");
        expect(yield* control.live).toEqual([]);
      }),
    ));
});

describe("memory store", () => {
  const key = DurableStore.storeKey("n", Schema.Int);

  test("modify is atomic", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryStore;
        yield* Effect.forEach(
          Array.from({ length: 50 }),
          () => store.modify(key, (n) => [undefined, Option.some(Option.getOrElse(n, () => 0) + 1)]),
          { concurrency: "unbounded" },
        );
        expect(yield* store.get(key)).toEqual(Option.some(50));
      }),
    ));

  test("a failing write writes nothing; a changed codec is an error", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryStore;
        const bad = DurableStore.put(DurableStore.storeKey("bad", Schema.Unknown), () => 1);
        expect((yield* Effect.flip(store.write([DurableStore.put(key, 1), bad])))._tag).toBe("StoreError");
        expect(Option.isNone(yield* store.get(key))).toBe(true);
        yield* store.write([DurableStore.put(key, 1)]);
        const error = yield* Effect.flip(store.get(DurableStore.storeKey("n", Schema.String)));
        expect(error).toMatchObject({ _tag: "StoreError", key: "n" });
      }),
    ));
});

test("rescue uploads are capped, whole and separated by session", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* RescueStore;
      const put = { sessionKey: testSessionKey, kind: "git-bundle", headSha: null, id: "a", bytes: 2, data: Stream.make(new Uint8Array([1, 2])) } as const;
      const first = yield* store.put(put);
      expect((yield* Effect.flip(store.put({ ...put, id: "b", bytes: 3 })))._tag).toBe("RescueInterrupted");
      expect(yield* store.list(testSessionKey)).toEqual([first.key]);
      expect(yield* store.list(sessionKey({ source: "http", tenantId: "board", externalSessionId: "ses" }))).toEqual([]);
      const big = yield* Effect.flip(store.put({ ...put, bytes: 5 }));
      expect(big._tag).toBe("RescueTooLarge");
      yield* store.removeSession(testSessionKey);
      expect((yield* Effect.flip(store.get(first.key)))._tag).toBe("RescueNotFound");
    }).pipe(Effect.provide(layerRescueMemory(4))),
  ));

test("slots are idempotent per session", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const slots = yield* SessionSlots;
      const other = sessionKey({ source: "http", tenantId: "board", externalSessionId: "2" });
      yield* slots.acquire(testSessionKey);
      yield* slots.acquire(testSessionKey);
      expect((yield* Effect.flip(slots.acquire(other)))._tag).toBe("NoSessionSlot");
      yield* slots.release(testSessionKey);
      yield* slots.acquire(other);
    }).pipe(Effect.provide(layerSessionSlotsMemory(1))),
  ));
