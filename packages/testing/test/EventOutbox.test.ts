import { describe, expect, test } from "bun:test";
import { layerSessionStoreMemory, testSessionKey } from "../src/index.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import {
  DELIVERY_BACKOFF_MS,
  DELIVERY_GIVE_UP_MS,
  EventOutbox,
  layerEventOutbox,
  MAX_EVENTS,
  type SessionEventBody,
} from "@sortie/core";

const layer = layerEventOutbox.pipe(Layer.provideMerge(layerSessionStoreMemory), Layer.provideMerge(TestClock.layer()));
const run = <A, E>(effect: Effect.Effect<A, E, EventOutbox>) => Effect.runPromise(effect.pipe(Effect.provide(layer)));

const message = (text: string): SessionEventBody => ({ _tag: "Message", text });
const thought: SessionEventBody = { _tag: "Thought", text: "hm", ephemeral: false };
const append = (body: SessionEventBody) =>
  EventOutbox.pipe(Effect.flatMap((outbox) => outbox.append({ sessionKey: testSessionKey, body })));
const down = { message: "503", retryable: true };

describe("EventOutbox", () => {
  test("seq is gapless under concurrent appends", () =>
    run(
      Effect.gen(function* () {
        const outbox = yield* EventOutbox;
        yield* Effect.forEach(Array.from({ length: 20 }, (_, i) => message(String(i))), append, {
          concurrency: "unbounded",
        });
        const seqs = (yield* outbox.after(0)).map((event) => event.seq);
        expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        expect((yield* outbox.after(18)).map((event) => event.seq)).toEqual([19, 20]);
        expect(yield* outbox.after(0, 3)).toHaveLength(3);
      }),
    ));

  test("delivers in order; a failing head blocks the rest until its backoff passes", () =>
    run(
      Effect.gen(function* () {
        const outbox = yield* EventOutbox;
        yield* append(message("1"));
        yield* append(message("2"));
        const first = Option.getOrThrow(yield* outbox.next);
        expect([first.event.seq, first.attempt]).toEqual([1, 1]);

        expect(yield* outbox.failed(1, down)).toEqual({ _tag: "Retry", at: DELIVERY_BACKOFF_MS[0]! });
        expect(Option.isNone(yield* outbox.next)).toBe(true);
        expect(yield* outbox.nextDueAt).toEqual(Option.some(DELIVERY_BACKOFF_MS[0]!));

        yield* TestClock.adjust(DELIVERY_BACKOFF_MS[0]!);
        const second = Option.getOrThrow(yield* outbox.next);
        expect([second.event.seq, second.attempt]).toEqual([1, 2]);
        yield* outbox.delivered(1);
        yield* outbox.delivered(1); // a duplicate report must not settle the next event
        expect(Option.getOrThrow(yield* outbox.next).event.seq).toBe(2);
        yield* outbox.delivered(2);
        expect(Option.isNone(yield* outbox.next)).toBe(true);
        expect(Option.isNone(yield* outbox.nextDueAt)).toBe(true);
      }),
    ));

  test("Retry-After stretches the backoff", () =>
    run(
      Effect.gen(function* () {
        const outbox = yield* EventOutbox;
        yield* append(message("1"));
        expect(yield* outbox.failed(1, { ...down, retryAfterMs: 90_000 })).toEqual({ _tag: "Retry", at: 90_000 });
      }),
    ));

  test("gives up after a day, on a permanent failure, and at once on progress", () =>
    run(
      Effect.gen(function* () {
        const outbox = yield* EventOutbox;
        yield* append(thought);
        expect(yield* outbox.failed(1, down)).toEqual({ _tag: "Abandoned" });

        yield* append(message("2"));
        expect((yield* outbox.failed(2, { message: "400", retryable: false }))._tag).toBe("Abandoned");

        yield* append(message("3"));
        yield* outbox.failed(3, down);
        yield* TestClock.adjust(DELIVERY_GIVE_UP_MS);
        expect((yield* outbox.failed(3, down))._tag).toBe("Abandoned");
        expect(yield* outbox.state).toMatchObject({ settledSeq: 3, abandoned: 3, lastError: "503" });
      }),
    ));

  test("keeps the last events, but never drops an undelivered one", () =>
    run(
      Effect.gen(function* () {
        const outbox = yield* EventOutbox;
        for (let i = 1; i <= MAX_EVENTS + 5; i++) yield* append(message(String(i)));
        expect(yield* outbox.after(0)).toHaveLength(MAX_EVENTS + 5);
        for (let i = 1; i <= MAX_EVENTS + 5; i++) yield* outbox.delivered(i);
        yield* append(message("last"));
        const kept = yield* outbox.after(0);
        expect(kept).toHaveLength(MAX_EVENTS);
        expect(kept.at(-1)?.seq).toBe(MAX_EVENTS + 6);
      }),
    ));

  test("a closed outbox records without delivering", () =>
    run(
      Effect.gen(function* () {
        const outbox = yield* EventOutbox;
        yield* append(message("1"));
        yield* outbox.close;
        yield* append(message("2"));
        expect(Option.isNone(yield* outbox.next)).toBe(true);
        expect(Option.isNone(yield* outbox.nextDueAt)).toBe(true);
        expect(yield* outbox.after(0)).toHaveLength(2);
      }),
    ));
});
