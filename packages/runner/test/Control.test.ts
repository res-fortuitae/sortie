import type { ControlCommand, RunnerEvent } from "@sortie/core";
import { describe, expect, test } from "bun:test";
import type { Done } from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Control, layerControl, reconnectDelay } from "../src/Control.ts";
import { ControlConnectError, ControlConnector } from "../src/ControlConnector.ts";
import { acknowledge, emptyOutbox, enqueue } from "../src/ControlOutbox.ts";
import { layerStarted, settle } from "./support.ts";

interface Frame {
  readonly _tag: string;
  readonly seq?: number;
  readonly ack?: number;
  readonly text?: string;
}

class Peer extends Context.Service<
  Peer,
  {
    readonly connections: Effect.Effect<number>;
    readonly frames: Effect.Effect<ReadonlyArray<Frame>>;
    readonly reply: (frame: object) => Effect.Effect<void>;
    readonly drop: Effect.Effect<void>;
    readonly refuse: (refused: boolean) => Effect.Effect<void>;
    readonly dialled: Effect.Effect<ReadonlyArray<string>>;
  }
>()("test/Peer") {}

const layerPeer = Layer.effectContext(
  Effect.gen(function* () {
    const sockets = yield* Ref.make<ReadonlyArray<Queue.Queue<string, Done>>>([]);
    const frames = yield* Ref.make<ReadonlyArray<Frame>>([]);
    const refused = yield* Ref.make(false);
    const dialled = yield* Ref.make<ReadonlyArray<string>>([]);
    const current = Ref.get(sockets).pipe(Effect.map((all) => all.at(-1)!));
    return Context.make(ControlConnector, {
      connect: (url, token) =>
        Effect.gen(function* () {
          yield* Ref.update(dialled, (all) => [...all, `${url} ${Redacted.value(token)}`]);
          if (yield* Ref.get(refused)) return yield* new ControlConnectError({ message: "refused" });
          const queue = yield* Queue.unbounded<string, Done>();
          yield* Ref.update(sockets, (all) => [...all, queue]);
          return {
            send: (text) => Ref.update(frames, (all) => [...all, JSON.parse(text)]).pipe(Effect.as(true)),
            frames: Stream.fromQueue(queue),
          };
        }),
    }).pipe(
      Context.add(Peer, {
        connections: Ref.get(sockets).pipe(Effect.map((all) => all.length)),
        frames: Ref.get(frames),
        reply: (frame) =>
          current.pipe(Effect.flatMap((queue) => Queue.offer(queue, JSON.stringify(frame))), Effect.andThen(settle)),
        drop: current.pipe(Effect.flatMap(Queue.end), Effect.andThen(settle)),
        refuse: (value) => Ref.set(refused, value),
        dialled: Ref.get(dialled),
      }),
    );
  }),
);

const run = <A, E>(effect: Effect.Effect<A, E, Control | Peer>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* settle;
      const value = yield* effect;
      // Nothing may be left for the closing drain to wait for.
      yield* (yield* Peer).reply({ _tag: "Ack", ack: 1_000 });
      return value;
    }).pipe(
      Effect.provide(
        layerControl.pipe(
          Layer.provideMerge(layerPeer),
          Layer.provideMerge(layerStarted()),
          Layer.provideMerge(TestClock.layer()),
        ),
      ),
    ),
  );

const thought = (text: string): RunnerEvent => ({ _tag: "Thought", text, ephemeral: false });
const send = (event: RunnerEvent) => Control.pipe(Effect.flatMap((control) => control.send(event)), Effect.andThen(settle));
const texts = (frames: ReadonlyArray<Frame>) => frames.filter((f) => f._tag === "Thought").map((f) => [f.seq, f.text]);

describe("Control", () => {
  test("the bearer never travels in the URL", () =>
    run(
      Effect.gen(function* () {
        expect(yield* (yield* Peer).dialled).toEqual(["wss://worker.example/vm/linear_s1/ws tok"]);
      }),
    ));

  test("resends what was not acknowledged after a reconnect, and only that", () =>
    run(
      Effect.gen(function* () {
        const peer = yield* Peer;
        yield* send(thought("a"));
        yield* send(thought("b"));
        yield* peer.reply({ _tag: "Ack", ack: 1 });
        yield* peer.drop;
        yield* send(thought("c"));
        yield* TestClock.adjust("500 millis");
        yield* settle;
        expect(yield* peer.connections).toBe(2);
        expect(texts(yield* peer.frames)).toEqual([
          [1, "a"],
          [2, "b"],
          [2, "b"],
          [3, "c"],
        ]);
      }),
    ));

  test("a command is delivered once and acknowledged each time", () =>
    run(
      Effect.gen(function* () {
        const control = yield* Control;
        const peer = yield* Peer;
        const seen = yield* Ref.make<ReadonlyArray<ControlCommand>>([]);
        yield* control.commands.pipe(
          Stream.runForEach((command) => Ref.update(seen, (all) => [...all, command])),
          Effect.forkChild,
        );
        yield* peer.reply({ _tag: "Prompt", text: "x", seq: 1 });
        yield* peer.reply({ _tag: "Prompt", text: "x", seq: 1 });
        yield* peer.reply({ _tag: "Nonsense" });
        yield* peer.reply({ _tag: "Stop", seq: 2 });
        expect(yield* Ref.get(seen)).toEqual([{ _tag: "Prompt", text: "x" }, { _tag: "Stop" }]);
        expect((yield* peer.frames).map(({ ack }) => ack)).toEqual([1, 1, 2]);
      }),
    ));

  test("heartbeats; silence drops the connection and redials", () =>
    run(
      Effect.gen(function* () {
        const peer = yield* Peer;
        yield* TestClock.adjust("20 seconds");
        yield* TestClock.adjust("20 seconds");
        expect((yield* peer.frames).map(({ _tag }) => _tag)).toEqual(["Heartbeat", "Heartbeat"]);
        expect(yield* peer.connections).toBe(1);
        yield* TestClock.adjust("20 seconds");
        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(yield* peer.connections).toBe(2);
      }),
    ));

  test("keeps dialling with growing delays", () =>
    run(
      Effect.gen(function* () {
        const peer = yield* Peer;
        yield* peer.refuse(true);
        yield* peer.drop;
        for (let i = 0; i < 10; i++) yield* TestClock.adjust("15 seconds").pipe(Effect.andThen(settle));
        expect((yield* peer.dialled).length).toBeGreaterThan(5);
        yield* peer.refuse(false);
        yield* TestClock.adjust("15 seconds");
        yield* settle;
        expect(yield* peer.connections).toBe(2);
      }),
    ));

  test("credentials are redacted from everything sent", () =>
    run(
      Effect.gen(function* () {
        yield* send(thought(`a oauth-token b ${btoa("x-access-token:tok")}`));
        expect(texts(yield* (yield* Peer).frames)).toEqual([[1, "a *** b ***"]]);
      }),
    ));

  test("drain waits for the acknowledgement, or its timeout", () =>
    run(
      Effect.gen(function* () {
        const control = yield* Control;
        const peer = yield* Peer;
        yield* send(thought("a"));
        const acked = yield* Effect.forkChild(control.drain("10 seconds"));
        yield* settle;
        yield* peer.reply({ _tag: "Ack", ack: 1 });
        yield* Fiber.join(acked);
        yield* send(thought("b"));
        const timed = yield* Effect.forkChild(control.drain("10 seconds"));
        yield* settle;
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(timed);
      }),
    ));
});

describe("outbox", () => {
  test("over capacity drops the oldest progress, never state", () => {
    const events = [thought("1"), { _tag: "NothingToPush" } as const, thought("2"), { _tag: "NothingToPush" } as const];
    const full = events.reduce((box, event) => enqueue(box, event, 2), emptyOutbox);
    expect(full.entries.map(({ seq }) => seq)).toEqual([2, 4]);
    expect(enqueue(full, { _tag: "NothingToPush" }, 2).entries).toHaveLength(3);
    expect(acknowledge(full, 2).entries.map(({ seq }) => seq)).toEqual([4]);
  });

  test("reconnectDelay is capped and jittered", () => {
    expect([reconnectDelay(0, 0), reconnectDelay(0, 1), reconnectDelay(50, 1)]).toEqual([250, 500, 15_000]);
  });
});
