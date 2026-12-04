/**
 * A session's outbound events: appended with a gapless `seq` in one atomic
 * write, then delivered in order, at least once, outside the event handler.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { deliveryClass, SessionEvent, type SessionEventBody } from "../Handoff.ts";
import type { SessionKey } from "../SessionKey.ts";
import { put, remove, storeFamily, storeKey, type DurableStore, type StoreError } from "./DurableStore.ts";
import { SessionStore } from "./SessionStore.ts";

/** Events kept for `GET …/events`; undelivered ones are never dropped by this. */
export const MAX_EVENTS = 500;
/** Delays before attempts 2, 3, …; the last one repeats. */
export const DELIVERY_BACKOFF_MS: ReadonlyArray<number> = [5_000, 30_000, 120_000, 600_000, 3_600_000];
/** An event that failed for this long is given up. */
export const DELIVERY_GIVE_UP_MS = 24 * 60 * 60 * 1000;

const OutboxState = Schema.Struct({
  /** Highest seq appended. */
  lastSeq: Schema.Int,
  /** Highest seq settled (delivered or given up). */
  settledSeq: Schema.Int,
  /** Oldest seq still stored. */
  firstSeq: Schema.Int,
  attempts: Schema.Int,
  firstFailedAt: Schema.NullOr(Schema.Int),
  nextAttemptAt: Schema.Int,
  abandoned: Schema.Int,
  lastError: Schema.NullOr(Schema.String),
  /** The receiver is gone: nothing more is delivered. */
  closed: Schema.Boolean,
});
export type OutboxState = typeof OutboxState.Type;

const EMPTY: OutboxState = {
  lastSeq: 0,
  settledSeq: 0,
  firstSeq: 1,
  attempts: 0,
  firstFailedAt: null,
  nextAttemptAt: 0,
  abandoned: 0,
  lastError: null,
  closed: false,
};

const STATE = storeKey("outbox", OutboxState);
const EVENTS = storeFamily("event:", SessionEvent);
const suffix = (seq: number) => String(seq).padStart(12, "0");

export interface DeliveryFailure {
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

export interface PendingDelivery {
  readonly event: SessionEvent;
  /** 1 for the first attempt. */
  readonly attempt: number;
}

export type FailureVerdict =
  | { readonly _tag: "Retry"; readonly at: number }
  | { readonly _tag: "Abandoned" };

const settle = (state: OutboxState, seq: number, lost: string | null): OutboxState => ({
  ...state,
  settledSeq: seq,
  attempts: 0,
  firstFailedAt: null,
  nextAttemptAt: 0,
  abandoned: state.abandoned + (lost === null ? 0 : 1),
  lastError: lost,
});

/** Pure: what a failed delivery of `event` (the head) does to the outbox. */
export const onDeliveryFailure = (
  state: OutboxState,
  event: SessionEvent,
  failure: DeliveryFailure,
  now: number,
): readonly [FailureVerdict, OutboxState] => {
  const firstFailedAt = state.firstFailedAt ?? now;
  const giveUp =
    !failure.retryable || deliveryClass(event.body) === "best_effort" || now - firstFailedAt >= DELIVERY_GIVE_UP_MS;
  if (giveUp) return [{ _tag: "Abandoned" }, settle(state, event.seq, failure.message)];
  const backoff = DELIVERY_BACKOFF_MS[Math.min(state.attempts, DELIVERY_BACKOFF_MS.length - 1)] ?? 0;
  const at = now + Math.max(backoff, failure.retryAfterMs ?? 0);
  return [
    { _tag: "Retry", at },
    { ...state, attempts: state.attempts + 1, firstFailedAt, nextAttemptAt: at, lastError: failure.message },
  ];
};

export interface AppendEvent {
  readonly sessionKey: SessionKey;
  readonly body: SessionEventBody;
  readonly metadata?: Readonly<Record<string, string>>;
}

export class EventOutbox extends Context.Service<
  EventOutbox,
  {
    readonly append: (event: AppendEvent) => Effect.Effect<SessionEvent, StoreError>;
    /** Stored events with `seq > after`, oldest first. */
    readonly after: (seq: number, limit?: number) => Effect.Effect<ReadonlyArray<SessionEvent>, StoreError>;
    readonly state: Effect.Effect<OutboxState, StoreError>;
    /** The one event to deliver now: the oldest unsettled, if its backoff has passed. */
    readonly next: Effect.Effect<Option.Option<PendingDelivery>, StoreError>;
    /** When `next` will have something, for the alarm. */
    readonly nextDueAt: Effect.Effect<Option.Option<number>, StoreError>;
    /** Settles `seq` if it is the head; a stale report is ignored. */
    readonly delivered: (seq: number) => Effect.Effect<void, StoreError>;
    readonly failed: (seq: number, failure: DeliveryFailure) => Effect.Effect<FailureVerdict, StoreError>;
    /** The receiver answered "gone": keep recording, stop delivering. */
    readonly close: Effect.Effect<void, StoreError>;
  }
>()("@sortie/core/EventOutbox") {}

export const makeEventOutbox = (store: DurableStore): Effect.Effect<EventOutbox["Service"]> =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const read = store.get(STATE).pipe(Effect.map(Option.getOrElse(() => EMPTY)));
    const eventAt = (seq: number) => store.get(EVENTS.key(suffix(seq)));
    const save = (state: OutboxState) => store.write([put(STATE, state)]);
    const pending = (state: OutboxState) => !state.closed && state.settledSeq < state.lastSeq;

    return EventOutbox.of({
      append: ({ sessionKey, body, metadata }) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const state = yield* read;
            const at = yield* Clock.currentTimeMillis;
            const event: SessionEvent = { sessionKey, seq: state.lastSeq + 1, at, body, metadata: metadata ?? {} };
            // A closed outbox has nothing left to deliver.
            const settledSeq = state.closed ? event.seq : state.settledSeq;
            const firstKept = Math.max(state.firstSeq, Math.min(settledSeq + 1, event.seq - MAX_EVENTS + 1));
            const trimmed = Array.from({ length: firstKept - state.firstSeq }, (_, i) =>
              remove(EVENTS.key(suffix(state.firstSeq + i))),
            );
            yield* store.write([
              put(EVENTS.key(suffix(event.seq)), event),
              put(STATE, { ...state, lastSeq: event.seq, settledSeq, firstSeq: firstKept }),
              ...trimmed,
            ]);
            return event;
          }),
        ),
      after: (seq, limit) =>
        store
          .list(EVENTS, { after: suffix(Math.max(0, seq)), ...(limit === undefined ? {} : { limit }) })
          .pipe(Effect.map((entries) => entries.map((entry) => entry.value))),
      state: read,
      next: Effect.gen(function* () {
        const state = yield* read;
        const now = yield* Clock.currentTimeMillis;
        if (!pending(state) || state.nextAttemptAt > now) return Option.none();
        const event = yield* eventAt(state.settledSeq + 1);
        return Option.map(event, (value) => ({ event: value, attempt: state.attempts + 1 }));
      }),
      nextDueAt: read.pipe(
        Effect.map((state) => (pending(state) ? Option.some(state.nextAttemptAt) : Option.none())),
      ),
      delivered: (seq) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const state = yield* read;
            if (seq === state.settledSeq + 1 && seq <= state.lastSeq) yield* save(settle(state, seq, null));
          }),
        ),
      failed: (seq, failure) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const state = yield* read;
            const event = seq === state.settledSeq + 1 ? yield* eventAt(seq) : Option.none();
            if (Option.isNone(event)) return { _tag: "Abandoned" } satisfies FailureVerdict;
            const now = yield* Clock.currentTimeMillis;
            const [verdict, next] = onDeliveryFailure(state, event.value, failure, now);
            yield* save(next);
            return verdict;
          }),
        ),
      close: lock.withPermits(1)(
        Effect.gen(function* () {
          const state = yield* read;
          yield* save({ ...settle(state, state.lastSeq, null), abandoned: state.abandoned, closed: true });
        }),
      ),
    });
  });

export const layerEventOutbox: Layer.Layer<EventOutbox, never, SessionStore> = Layer.effect(
  EventOutbox,
  SessionStore.pipe(Effect.flatMap(makeEventOutbox)),
);
