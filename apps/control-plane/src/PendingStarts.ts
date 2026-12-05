/**
 * Sessions accepted at the edge that do not exist yet. A message may overtake
 * its session's start in the queue; this tells it from one that belongs to no
 * session at all.
 */
import { DurableStore, QueueMessage, sessionKey, type SessionKey } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Longer than the queue retries a start (`Consumer.ts`). */
export const PENDING_TTL_MS = 20 * 60 * 1000;

const Pending = Schema.Struct({
  /** The message that asked for it. */
  messageId: Schema.NullOr(Schema.String),
  expiresAt: Schema.Int,
  /** A conversational request waiting for the requester to select a repository. */
  repositoryRequest: Schema.optionalKey(QueueMessage),
});
export type Pending = typeof Pending.Type;

export class PendingStarts extends Context.Service<
  PendingStarts,
  {
    /** Before the start is queued. */
    readonly note: (sessionKey: SessionKey, messageId: string | undefined) => Effect.Effect<void, DurableStore.StoreError>;
    readonly waitForRepository: (message: QueueMessage) => Effect.Effect<void, DurableStore.StoreError>;
    readonly find: (sessionKey: SessionKey) => Effect.Effect<Option.Option<Pending>, DurableStore.StoreError>;
    /** The session exists now, or was refused. */
    readonly clear: (sessionKey: SessionKey) => Effect.Effect<void, DurableStore.StoreError>;
    /** Forget starts the queue gave up. */
    readonly expire: Effect.Effect<void, DurableStore.StoreError>;
  }
>()("@sortie/control-plane/PendingStarts") {}

const PENDING = DurableStore.storeFamily("pending-start:", Pending);

export const makePendingStarts = (store: DurableStore.DurableStore): PendingStarts["Service"] => ({
  note: (sessionKey, messageId) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const existing = yield* store.get(PENDING.key(sessionKey));
      if (Option.isSome(existing) && existing.value.expiresAt > now && existing.value.repositoryRequest !== undefined) return;
      yield* store.write([
        DurableStore.put(PENDING.key(sessionKey), { messageId: messageId ?? null, expiresAt: now + PENDING_TTL_MS }),
      ]);
    }),
  waitForRepository: (message) => Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const event = message.event;
    if (event._tag !== "SessionStarted") return;
    yield* store.write([DurableStore.put(PENDING.key(sessionKey(event)), {
      messageId: event.messageId ?? null, expiresAt: now + 24 * 60 * 60 * 1000, repositoryRequest: message,
    })]);
  }),
  find: (sessionKey) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      return Option.filter(yield* store.get(PENDING.key(sessionKey)), ({ expiresAt }) => expiresAt > now);
    }),
  clear: (sessionKey) => store.write([DurableStore.remove(PENDING.key(sessionKey))]),
  expire: Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const expired = (yield* store.list(PENDING)).filter(({ value }) => value.expiresAt <= now);
    yield* store.write(expired.map(({ suffix }) => DurableStore.remove(PENDING.key(suffix))));
  }),
});
