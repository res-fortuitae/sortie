/**
 * The control channel: `RunnerEvent`s up, `ControlCommand`s down, each
 * delivered once across reconnects.
 *
 * Liveness: a heartbeat goes up every period and the control plane answers
 * every frame, so 2.5 periods of silence mean a dead connection whatever TCP
 * says. It is dropped and redialled with capped, jittered backoff.
 */
import { ACK_TAG, type ControlCommand, ControlCommandJson, type FrameMeta, FrameMetaJson, RunnerEvent } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ControlConnector, type ControlConnection } from "./ControlConnector.ts";
import {
  acceptCommand,
  acknowledge,
  emptyOutbox,
  enqueue,
  markWritten,
  nextUnwritten,
  reconnected,
} from "./ControlOutbox.ts";
import { redactDeep, sessionSecrets, StartedSession } from "./StartedSession.ts";

export class Control extends Context.Service<
  Control,
  {
    /** Queue an event for delivery, with every credential redacted. */
    readonly send: (event: RunnerEvent) => Effect.Effect<void>;
    /** Commands in order. Single consumer. */
    readonly commands: Stream.Stream<ControlCommand>;
    /** Wait, at most this long, until everything sent was acknowledged. */
    readonly drain: (timeout: Duration.Input) => Effect.Effect<void>;
  }
>()("@sortie/runner/Control") {}

const DEFAULT_HEARTBEAT_SECONDS = 20;
const DEAD_AFTER_PERIODS = 2.5;
const FIRST_DELAY_MS = 500;
const MAX_DELAY_MS = 15_000;
const MAX_UNACKNOWLEDGED = 10_000;
const CLOSE_DRAIN = "10 seconds";

const encodeEvent = Schema.encodeEffect(RunnerEvent);
const decodeMeta = Schema.decodeUnknownOption(FrameMetaJson);
const decodeCommand = Schema.decodeUnknownOption(ControlCommandJson);
const decodeRedacted = Schema.decodeUnknownEffect(Schema.toEncoded(RunnerEvent));
const FrameText = Schema.fromJsonString(Schema.Unknown);
const encodeFrame = Schema.encodeEffect(FrameText);

export const reconnectDelay = (attempt: number, random: number): number => {
  const ceiling = Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** attempt);
  return Math.round(ceiling / 2 + random * (ceiling / 2));
};

const makeControl = Effect.gen(function* () {
  const session = yield* StartedSession;
  const connector = yield* ControlConnector;
  const redact = redactDeep(sessionSecrets(session));
  const heartbeat = Duration.seconds(session.control?.heartbeatSeconds ?? DEFAULT_HEARTBEAT_SECONDS);
  const deadAfter = Duration.toMillis(heartbeat) * DEAD_AFTER_PERIODS;

  const outbox = yield* SubscriptionRef.make(emptyOutbox);
  const wake = yield* Queue.sliding<void>(1);
  const commands = yield* Effect.acquireRelease(Queue.unbounded<ControlCommand>(), Queue.shutdown);
  const lastFrameAt = yield* Ref.make(0);
  const attempts = yield* Ref.make(0);

  const send = (event: RunnerEvent) =>
    encodeEvent(event).pipe(
      Effect.map(redact),
      Effect.flatMap(decodeRedacted),
      // The event is ours and typed: failing to encode it is a defect.
      Effect.orDie,
      Effect.flatMap((encoded) =>
        SubscriptionRef.update(outbox, (state) => enqueue(state, encoded, MAX_UNACKNOWLEDGED)),
      ),
      Effect.andThen(Queue.offer(wake, undefined)),
      Effect.asVoid,
    );

  const sendFrame = (connection: ControlConnection, frame: object) =>
    encodeFrame(frame).pipe(Effect.orDie, Effect.flatMap(connection.send));

  const sendHeartbeat = (connection: ControlConnection) =>
    SubscriptionRef.get(outbox).pipe(
      Effect.flatMap(({ lastCommand }) => sendFrame(connection, { _tag: "Heartbeat", ack: lastCommand })),
    );

  /** Write everything not yet written; false when the connection is gone. */
  const flush = (connection: ControlConnection): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const state = yield* SubscriptionRef.get(outbox);
      const entry = nextUnwritten(state);
      if (entry === undefined) return true;
      if (!(yield* sendFrame(connection, { ...entry.event, seq: entry.seq, ack: state.lastCommand }))) return false;
      yield* SubscriptionRef.update(outbox, (current) => markWritten(current, entry.seq));
      return yield* flush(connection);
    });

  const write = (connection: ControlConnection): Effect.Effect<void> =>
    flush(connection).pipe(
      Effect.flatMap((alive) =>
        alive ? Queue.take(wake).pipe(Effect.flatMap(() => write(connection))) : Effect.void,
      ),
    );

  const receive = (connection: ControlConnection, text: string) =>
    Effect.gen(function* () {
      yield* Ref.set(lastFrameAt, yield* Clock.currentTimeMillis);
      const meta = Option.getOrElse(decodeMeta(text), (): FrameMeta => ({}));
      const { ack } = meta;
      if (ack !== undefined) yield* SubscriptionRef.update(outbox, (state) => acknowledge(state, ack));
      if (meta._tag === ACK_TAG) return;
      const command = decodeCommand(text);
      if (Option.isNone(command)) return yield* Effect.logWarning("ignored an invalid control frame");
      const accepted = yield* SubscriptionRef.modify(outbox, (state) => acceptCommand(state, meta.seq));
      if (accepted) yield* Queue.offer(commands, command.value);
      if (meta.seq !== undefined) yield* sendHeartbeat(connection);
    });

  const beat = (connection: ControlConnection): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* Effect.sleep(heartbeat);
      const silence = (yield* Clock.currentTimeMillis) - (yield* Ref.get(lastFrameAt));
      if (silence > deadAfter) return yield* Effect.logWarning("the control plane is silent; reconnecting");
      if (!(yield* sendHeartbeat(connection))) return;
      return yield* beat(connection);
    });

  const connection = Effect.gen(function* () {
    const current = yield* connector.connect(session.controlUrl, session.sessionToken);
    yield* Ref.set(attempts, 0);
    yield* Ref.set(lastFrameAt, yield* Clock.currentTimeMillis);
    yield* SubscriptionRef.update(outbox, reconnected);
    yield* Effect.raceAllFirst([
      current.frames.pipe(Stream.runForEach((text) => receive(current, text))),
      write(current),
      beat(current),
    ]);
  }).pipe(Effect.scoped);

  const dial = connection.pipe(
    Effect.catch((error) => Effect.logWarning("control connection failed", error.message)),
    Effect.andThen(Ref.getAndUpdate(attempts, (count) => count + 1)),
    Effect.flatMap((attempt) => Effect.map(Random.next, (random) => reconnectDelay(attempt, random))),
    Effect.flatMap((delay) => Effect.sleep(delay)),
    Effect.forever,
  );

  const drain = (timeout: Duration.Input) =>
    SubscriptionRef.changes(outbox).pipe(
      Stream.filter(({ entries }) => entries.length === 0),
      Stream.take(1),
      Stream.runDrain,
      Effect.timeoutOption(timeout),
      Effect.asVoid,
    );

  yield* Effect.forkScoped(dial);
  yield* Effect.addFinalizer(() => drain(CLOSE_DRAIN));

  return Control.of({ send, commands: Stream.fromQueue(commands), drain });
});

export const layerControl: Layer.Layer<Control, never, StartedSession | ControlConnector> = Layer.effect(
  Control,
  makeControl,
);
