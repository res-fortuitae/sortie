import { ACK_TAG, DurableStore, RunnerChannel, SessionStore } from "@sortie/core";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { closeSockets, layerRunnerChannel, layerSessionStore, type RunnerSocket, type SessionStorage } from "../src/SessionHost.ts";

const N = DurableStore.storeKey("n", Schema.Int);

/** Durable Object storage, as far as a session needs it. */
const memory = (fail: { current: boolean } = { current: false }) => {
  const data = new Map<string, unknown>();
  const alarms: Array<number | null> = [null];
  const call = <A>(f: () => A) =>
    Effect.suspend(() => (fail.current ? Effect.die(new Error("storage is gone")) : Effect.sync(f)));
  const entry = {
    get: (name: string) => call(() => data.get(name)),
    put: (name: string, value: unknown) => call(() => void data.set(name, value)),
    delete: (name: string) => call(() => data.delete(name)),
  };
  const storage = {
    ...entry,
    list: ({ prefix = "" }: { readonly prefix?: string }) =>
      call(() => new Map([...data].filter(([name]) => name.startsWith(prefix)))),
    transaction: (body: (txn: typeof entry) => Effect.Effect<unknown>) => body(entry),
    deleteAll: () => call(() => data.clear()),
    getAlarm: () => call(() => alarms.at(-1) ?? null),
    setAlarm: (at: number) => call(() => void alarms.push(at)),
    deleteAlarm: () => call(() => void alarms.push(null)),
  };
  // The platform's overloads cannot be written as one implementation.
  return { storage: storage as unknown as SessionStorage, data, alarms };
};

const withStore = <A, E>(storage: SessionStorage, use: (store: SessionStore["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(SessionStore.pipe(Effect.flatMap(use), Effect.provide(layerSessionStore(storage))));

describe("a session's store", () => {
  test("forgets everything when asked to", async () => {
    const { storage, data } = memory();
    await withStore(storage, (store) =>
      Effect.gen(function* () {
        yield* store.write([DurableStore.put(N, 1)]);
        expect(yield* store.get(N)).toEqual(Option.some(1));
        yield* store.removeAll;
      }),
    );
    expect(data.size).toBe(0);
  });

  test("sets the alarm only when it changes, never in the past, and deletes it", async () => {
    const { storage, alarms } = memory();
    await withStore(storage, (store) =>
      Effect.gen(function* () {
        expect(yield* store.getAlarm).toEqual(Option.none());
        yield* store.setAlarm(5);
        yield* store.setAlarm(5);
        expect(yield* store.getAlarm).toEqual(Option.some(5));
        yield* store.setAlarm(0);
        yield* store.setAlarm(null);
        yield* store.setAlarm(null);
      }),
    );
    expect(alarms).toEqual([null, 5, 1, null]);
  });

  test("a platform failure is a StoreError", async () => {
    const { storage } = memory({ current: true });
    await withStore(storage, (store) =>
      Effect.gen(function* () {
        for (const call of [store.get(N), store.write([DurableStore.put(N, 1)]), store.removeAll, store.getAlarm, store.setAlarm(1)]) {
          expect(yield* Effect.flip(Effect.asVoid<unknown, DurableStore.StoreError, never>(call))).toMatchObject({
            _tag: "StoreError",
            message: "storage is gone",
          });
        }
      }),
    );
  });
});

describe("the runner's channel", () => {
  const sockets = Effect.gen(function* () {
    const heard = yield* Ref.make<ReadonlyArray<string>>([]);
    const say = (text: string) => Ref.update(heard, (all) => [...all, text]);
    const open: RunnerSocket = { send: say, close: (code, reason) => say(`closed ${code} ${reason}`) };
    const gone: RunnerSocket = {
      send: () => Effect.die(new Error("closed")),
      close: () => Effect.die(new Error("closed")),
    };
    return { heard, open, gone };
  });
  const channel = (all: ReadonlyArray<RunnerSocket>) =>
    RunnerChannel.pipe(Effect.provide(layerRunnerChannel(Effect.succeed(all))));

  test("reaches whatever socket is open, and says when none is", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { heard, open, gone } = yield* sockets;
        const both = yield* channel([gone, open]);
        expect(yield* both.connected).toBe(true);
        expect(yield* both.send({ seq: 3, command: { _tag: "Stop" } })).toBe(true);
        yield* both.ack(7);
        yield* both.close("done");
        expect(yield* Ref.get(heard)).toEqual([
          JSON.stringify({ _tag: "Stop", seq: 3 }),
          JSON.stringify({ _tag: ACK_TAG, ack: 7 }),
          "closed 1000 done",
        ]);
        expect(yield* (yield* channel([gone])).send({ seq: 1, command: { _tag: "Stop" } })).toBe(false);
        expect(yield* (yield* channel([])).connected).toBe(false);
      }),
    ));

  test("a replaced socket is told so", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { heard, open, gone } = yield* sockets;
        yield* closeSockets(Effect.succeed([gone, open]), 4000, "replaced");
        expect(yield* Ref.get(heard)).toEqual(["closed 4000 replaced"]);
      }),
    ));
});
