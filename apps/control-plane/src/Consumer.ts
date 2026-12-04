/** Both ends of the queue: what is done with a message, and with one that never could be. */
import { IdempotencyStore, type InboundEvent, Integrations, type SessionKey, sessionKey } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { dispatch, report } from "./Dispatch.ts";
import { EventSpool, QueuedEvent } from "./EventSpool.ts";
import { PendingStarts } from "./PendingStarts.ts";
import { Sessions } from "./Rpc.ts";

/** Deliveries after the first, with {@link retryDelaySeconds} between: about a quarter of an hour. */
export const MAX_RETRIES = 12;
/** Of a dead letter. Its work is small; the queue keeps it meanwhile. */
export const DEAD_LETTER_RETRIES = 50;

/** Before the delivery after the `attempts`th. */
export const retryDelaySeconds = (attempts: number): number => Math.min(120, 5 * 2 ** Math.max(0, attempts - 1));

const decodeQueued = Schema.decodeUnknownOption(QueuedEvent);

const opened = (body: unknown) =>
  Effect.gen(function* () {
    const queued = decodeQueued(body);
    if (Option.isNone(queued)) {
      yield* Effect.logError("dropping malformed queue message");
      return Option.none();
    }
    const message = yield* (yield* EventSpool).open(queued.value);
    return Option.map(message, (found) => ({ queued: queued.value, message: found }));
  });

/** The message's event reaches its session, or this fails. */
export const consume = (body: unknown) =>
  Effect.gen(function* () {
    const found = yield* opened(body);
    if (Option.isNone(found)) return;
    yield* dispatch(found.value.message);
    yield* (yield* EventSpool).discard(found.value.queued);
  });

const LOST: Record<InboundEvent["_tag"], string> = {
  SessionStarted: "Sortie could not start this session; an internal service was unavailable. Please ask again.",
  UserPrompted: "Sortie could not deliver this message to the session. Please send it again.",
  StopRequested: "Sortie could not stop the session. Please try again.",
};

/** A start that will not happen is not waited for, unless a newer one is. */
const forgetStart = (key: SessionKey, messageId: string | undefined) =>
  Effect.gen(function* () {
    const pending = yield* PendingStarts;
    const noted = yield* pending.find(key);
    if (Option.isSome(noted) && noted.value.messageId === (messageId ?? null)) yield* pending.clear(key);
  });

/** The queue gave a message up: the same delivery is accepted again, and the thread is told. */
export const abandon = (body: unknown) =>
  Effect.gen(function* () {
    const found = yield* opened(body);
    if (Option.isNone(found)) return;
    const { queued, message } = found.value;
    const { event } = message;
    const key = sessionKey(event);
    yield* Effect.logError(`gave up ${event._tag} for ${key}`);
    const store = yield* IdempotencyStore;
    yield* Effect.forEach(queued.claims, store.forget, { discard: true });
    if (event._tag === "SessionStarted") yield* forgetStart(key, event.messageId);
    const integration = (yield* Integrations).get(event.source);
    const meta =
      event._tag === "SessionStarted"
        ? event.meta
        : yield* (yield* Sessions).get(key).status().pipe(
            Effect.map((session) => session?.meta ?? {}),
            Effect.orElseSucceed(() => ({})),
          );
    yield* report(integration, event, meta, LOST[event._tag]);
    yield* (yield* EventSpool).discard(queued);
  });
