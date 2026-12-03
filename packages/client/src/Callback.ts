/** The receiving side of callbacks: verify, decode, and process each event once. */
import type { HttpKey } from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { PublicEvent, PublicEventJson } from "./Events.ts";
import { EVENT_SEQ_HEADER, type SignatureFailure, verify } from "./Signature.ts";

export interface CallbackRequest {
  readonly method: string;
  /** Path and query as received, before any rewriting. */
  readonly target: string;
  readonly headers: Headers;
  readonly body: string;
}

export class InvalidCallback extends Schema.TaggedError<InvalidCallback>()("InvalidCallback", {
  /** What to answer. */
  status: Schema.Literals([400, 401]),
  reason: Schema.String,
}) {}

const unauthenticated = (reason: SignatureFailure) => new InvalidCallback({ status: 401, reason });
const malformed = (reason: string) => new InvalidCallback({ status: 400, reason });

/** The event of an authentic callback. Repeats are authentic too: see `CallbackReceiver`. */
export const verifyCallback = (
  keys: ReadonlyArray<HttpKey>,
  request: CallbackRequest,
): Effect.Effect<PublicEvent, InvalidCallback> =>
  Effect.gen(function* () {
    yield* verify(keys, request, Object.fromEntries(request.headers)).pipe(
      Effect.mapError((error) => unauthenticated(error.reason)),
    );
    const event = yield* Schema.decodeEffect(PublicEventJson)(request.body).pipe(
      Effect.mapError(() => malformed("body")),
    );
    // Unsigned, so only ever a hint; it must not disagree with the body.
    const seq = request.headers.get(EVENT_SEQ_HEADER);
    if (seq !== null && seq !== String(event.seq)) return yield* malformed(EVENT_SEQ_HEADER);
    return event;
  });

/** Which events were processed. Back it with the listener's own database. */
export class CallbackLog extends Context.Service<
  CallbackLog,
  {
    readonly has: (sessionId: string, seq: number) => Effect.Effect<boolean>;
    /** Highest processed seq, 0 for none. */
    readonly highest: (sessionId: string) => Effect.Effect<number>;
    readonly record: (sessionId: string, seq: number) => Effect.Effect<void>;
  }
>()("@sortie/client/CallbackLog") {}

/** Forgets on restart, and grows with every event: for scripts and tests. */
export const layerCallbackLogMemory: Layer.Layer<CallbackLog> = Layer.effect(
  CallbackLog,
  Effect.gen(function* () {
    const log = yield* Ref.make<ReadonlyMap<string, ReadonlySet<number>>>(new Map());
    const seen = (sessionId: string) =>
      Ref.get(log).pipe(Effect.map((map): ReadonlySet<number> => map.get(sessionId) ?? new Set()));
    return CallbackLog.of({
      has: (sessionId, seq) => Effect.map(seen(sessionId), (set) => set.has(seq)),
      highest: (sessionId) => Effect.map(seen(sessionId), (set) => Math.max(0, ...set)),
      record: (sessionId, seq) =>
        Ref.update(log, (map) => new Map(map).set(sessionId, new Set(map.get(sessionId)).add(seq))),
    });
  }),
);

export interface ReceivedEvent {
  readonly event: PublicEvent;
  /** A newer event was processed before: do not let it move state backwards. */
  readonly late: boolean;
}

export type Receipt = "processed" | "duplicate";

export class CallbackReceiver extends Context.Service<
  CallbackReceiver,
  {
    /**
     * Runs `handle` at most once at a time, and once successfully per event. A
     * failure of `handle` leaves the event unprocessed: answer 5xx to have it
     * redelivered, 410 to end the session's deliveries.
     */
    readonly receive: <E, R>(
      request: CallbackRequest,
      handle: (received: ReceivedEvent) => Effect.Effect<void, E, R>,
    ) => Effect.Effect<Receipt, InvalidCallback | E, R>;
  }
>()("@sortie/client/CallbackReceiver") {}

export const layerCallbackReceiver = (
  keys: ReadonlyArray<HttpKey>,
): Layer.Layer<CallbackReceiver, never, CallbackLog> =>
  Layer.effect(
    CallbackReceiver,
    Effect.gen(function* () {
      const log = yield* CallbackLog;
      const lock = yield* Semaphore.make(1);
      return CallbackReceiver.of({
        receive: (request, handle) =>
          verifyCallback(keys, request).pipe(
            Effect.flatMap((event) =>
              lock.withPermits(1)(
                Effect.gen(function* () {
                  if (yield* log.has(event.sessionId, event.seq)) return "duplicate";
                  const late = event.seq < (yield* log.highest(event.sessionId));
                  yield* handle({ event, late });
                  yield* log.record(event.sessionId, event.seq);
                  return "processed";
                }),
              ),
            ),
          ),
      });
    }),
  );
