import { describe, expect, test } from "bun:test";
import type { HttpKey } from "../src/index.ts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { CallbackReceiver, type CallbackRequest, layerCallbackLogMemory, layerCallbackReceiver, Signature } from "../src/index.ts";

const KEY: HttpKey = { id: "k1", secret: Redacted.make("secret") };

const callback = (seq: number, overrides: { sessionId?: string; body?: string; key?: HttpKey } = {}) =>
  Effect.gen(function* () {
    const body =
      overrides.body ??
      JSON.stringify({
        sessionId: overrides.sessionId ?? "ses_1",
        seq,
        at: "2026-12-03T10:00:00.000Z",
        type: "message",
        metadata: {},
        data: { text: "hi" },
      });
    const parts = { method: "POST", target: "/sortie?x=1", body };
    const headers = yield* Signature.sign(overrides.key ?? KEY, parts);
    return { ...parts, headers: new Headers({ ...headers, "x-sortie-event-seq": String(seq) }) };
  });

const run = <A, E>(effect: Effect.Effect<A, E, CallbackReceiver>): Promise<A> =>
  effect.pipe(
    Effect.provide(layerCallbackReceiver([KEY]).pipe(Layer.provide(layerCallbackLogMemory))),
    Effect.provide(TestClock.layer()),
    Effect.runPromise,
  );

const receive = (request: CallbackRequest, log: Ref.Ref<ReadonlyArray<string>>) =>
  Effect.flatMap(CallbackReceiver, (receiver) =>
    receiver.receive(request, ({ event, late }) =>
      Ref.update(log, (all) => [...all, `${event.sessionId}/${event.seq}${late ? " late" : ""}`]),
    ),
  );

describe("CallbackReceiver", () => {
  test("drops duplicates, marks late events, keeps sessions apart", () =>
    run(
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const requests = yield* Effect.all([
          callback(1),
          callback(3),
          callback(3),
          callback(2),
          callback(2),
          callback(1, { sessionId: "ses_2" }),
        ]);
        const receipts = yield* Effect.forEach(requests, (request) => receive(request, log));
        expect(receipts).toEqual(["processed", "processed", "duplicate", "processed", "duplicate", "processed"]);
        expect(yield* Ref.get(log)).toEqual(["ses_1/1", "ses_1/3", "ses_1/2 late", "ses_2/1"]);
      }),
    ));

  test("a failed handler sees the event again", () =>
    run(
      Effect.gen(function* () {
        const receiver = yield* CallbackReceiver;
        const request = yield* callback(1);
        expect(yield* Effect.flip(receiver.receive(request, () => Effect.fail("boom")))).toBe("boom");
        expect(yield* receiver.receive(request, () => Effect.void)).toBe("processed");
      }),
    ));

  test("concurrent duplicates are handled once", () =>
    run(
      Effect.gen(function* () {
        const receiver = yield* CallbackReceiver;
        const request = yield* callback(1);
        const entered = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const count = yield* Ref.make(0);
        const handle = () =>
          Ref.update(count, (n) => n + 1).pipe(
            Effect.andThen(Deferred.succeed(entered, undefined)),
            Effect.andThen(Deferred.await(proceed)),
          );
        const first = yield* Effect.forkChild(receiver.receive(request, handle));
        yield* Deferred.await(entered);
        const second = yield* Effect.forkChild(receiver.receive(request, handle));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(proceed, undefined);
        expect([yield* Fiber.join(first), yield* Fiber.join(second)]).toEqual(["processed", "duplicate"]);
        expect(yield* Ref.get(count)).toBe(1);
      }),
    ));

  test("refuses what is not authentic", () =>
    run(
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const good = yield* callback(1);
        const refuse = (request: CallbackRequest) => Effect.flip(receive(request, log));
        expect(yield* refuse({ ...good, body: good.body.replace("hi", "ho") })).toMatchObject({ status: 401, reason: "mismatch" });
        expect(yield* refuse({ ...good, target: "/other" })).toMatchObject({ status: 401 });
        expect(yield* refuse({ ...good, method: "PUT" })).toMatchObject({ status: 401 });
        expect(yield* refuse(yield* callback(1, { key: { ...KEY, id: "old" } }))).toMatchObject({ reason: "unknown_key" });
        const seq = new Headers(good.headers);
        seq.set("x-sortie-event-seq", "9");
        expect(yield* refuse({ ...good, headers: seq })).toMatchObject({ status: 400 });
        expect(yield* refuse(yield* callback(1, { body: "{}" }))).toMatchObject({ status: 400, reason: "body" });
        yield* TestClock.adjust(Duration.minutes(6));
        expect(yield* refuse(good)).toMatchObject({ status: 401, reason: "stale" });
        expect(yield* Ref.get(log)).toEqual([]);
      }),
    ));
});
