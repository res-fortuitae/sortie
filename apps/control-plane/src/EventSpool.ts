/**
 * Accepted events on their way through the queue. A queue message holds
 * 128 KB; what is larger waits in the owner's store, and its reference travels.
 */
import { DurableStore, Ids, QueueMessage } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Below the queue's 128 KB, with room for the envelope. */
export const MAX_INLINE_BYTES = 100_000;
/** Longer than the queue and the dead-letter queue keep a message. */
export const SPOOL_TTL_MS = 5 * 24 * 60 * 60 * 1000;

export const DeliveryClaim = Schema.Struct({ scope: Schema.String, key: Schema.String });
export type DeliveryClaim = typeof DeliveryClaim.Type;

const claims = Schema.Array(DeliveryClaim);

/** What is on the queue. `claims` are those of the delivery that brought it. */
export const QueuedEvent = Schema.TaggedUnion({
  Inline: { message: QueueMessage, claims },
  Stored: { id: Schema.NonEmptyString, claims },
});
export type QueuedEvent = typeof QueuedEvent.Type;

export class EventSpool extends Context.Service<
  EventSpool,
  {
    readonly pack: (
      message: QueueMessage,
      claims: ReadonlyArray<DeliveryClaim>,
    ) => Effect.Effect<QueuedEvent, DurableStore.StoreError>;
    /** `None`: it was dealt with before. */
    readonly open: (queued: QueuedEvent) => Effect.Effect<Option.Option<QueueMessage>, DurableStore.StoreError>;
    /** It is dealt with. */
    readonly discard: (queued: QueuedEvent) => Effect.Effect<void, DurableStore.StoreError>;
    readonly expire: Effect.Effect<void, DurableStore.StoreError>;
  }
>()("@sortie/control-plane/EventSpool") {}

const SPOOLED = DurableStore.storeFamily("queued:", Schema.Struct({ message: QueueMessage, expiresAt: Schema.Int }));

const encodeMessage = Schema.encodeEffect(Schema.fromJsonString(QueueMessage));

export const makeEventSpool = (store: DurableStore.DurableStore, ids: Ids["Service"]): EventSpool["Service"] => ({
  pack: (message, claims) =>
    Effect.gen(function* () {
      // A decoded event always encodes.
      const json = yield* Effect.orDie(encodeMessage(message));
      if (new TextEncoder().encode(json).byteLength <= MAX_INLINE_BYTES) return { _tag: "Inline", message, claims };
      const id = yield* ids.deliveryId;
      const expiresAt = (yield* Clock.currentTimeMillis) + SPOOL_TTL_MS;
      yield* store.write([DurableStore.put(SPOOLED.key(id), { message, expiresAt })]);
      return { _tag: "Stored", id, claims };
    }),
  open: (queued) =>
    queued._tag === "Inline"
      ? Effect.succeedSome(queued.message)
      : store.get(SPOOLED.key(queued.id)).pipe(Effect.map(Option.map(({ message }) => message))),
  discard: (queued) =>
    queued._tag === "Inline" ? Effect.void : store.write([DurableStore.remove(SPOOLED.key(queued.id))]),
  expire: Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const expired = (yield* store.list(SPOOLED)).filter(({ value }) => value.expiresAt <= now);
    yield* store.write(expired.map(({ suffix }) => DurableStore.remove(SPOOLED.key(suffix))));
  }),
});
