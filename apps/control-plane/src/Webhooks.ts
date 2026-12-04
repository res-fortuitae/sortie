/**
 * The webhook edge: answer challenges, verify and decode, drop repeats,
 * queue, acknowledge. Nothing here waits for a session.
 */
import {
  type ClaimRef,
  Crypto,
  IdempotencyStore,
  type InboundEvent,
  type InboundRequest,
  Integrations,
  type Integration,
  type InvalidWebhook,
  sessionKey,
  type SessionStarted,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";
import { EventSpool, type QueuedEvent } from "./EventSpool.ts";
import { PendingStarts } from "./PendingStarts.ts";

/** Integrations must acknowledge within their app's deadline (Linear: 10s). */
export const ACKNOWLEDGE_TIMEOUT = "4 seconds";

/** The event was not queued; the sender must repeat it. */
export class QueueUnavailable extends Schema.TaggedError<QueueUnavailable>()("QueueUnavailable", {
  message: Schema.String,
}) {}

/** Where accepted events go. */
export class WebhookSink extends Context.Service<
  WebhookSink,
  { readonly send: (event: QueuedEvent) => Effect.Effect<void, QueueUnavailable> }
>()("@sortie/control-plane/WebhookSink") {}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers });

const refusal = (error: InvalidWebhook) => {
  switch (error.code) {
    case "malformed":
      return json({ error: error.reason }, 400);
    case "unavailable":
      return retryLater;
    // Never the reason of a failed signature.
    default:
      return json({ error: error.code ?? "unauthenticated" }, 401);
  }
};

const refused = (id: string, error: InvalidWebhook) =>
  Effect.logWarning(`rejected ${id} webhook: ${error.reason}`).pipe(Effect.as(refusal(error)));

/** Empty: Slack shows any text to the user. */
const accepted = HttpServerResponse.empty({ status: 200 });

const retryLater = json({ error: "try again" }, 503, { "retry-after": "5" });

/** Best effort: what the app shows meanwhile. */
const acknowledge = (integration: Integration, event: SessionStarted) =>
  Effect.suspend(() => integration.acknowledge(event)).pipe(
    Effect.timeout(ACKNOWLEDGE_TIMEOUT),
    Effect.catchCause((cause) => Effect.logWarning(`acknowledge failed for ${sessionKey(event)}`, cause)),
  );

/** Nobody is told of work before it is sure to be taken up. */
const accept = (
  integration: Integration,
  events: ReadonlyArray<InboundEvent>,
  origin: string,
  claims: ReadonlyArray<ClaimRef>,
) =>
  Effect.gen(function* () {
    const sink = yield* WebhookSink;
    const spool = yield* EventSpool;
    const pending = yield* PendingStarts;
    const starts = events.filter((event) => event._tag === "SessionStarted");
    const held = claims.map(({ scope, key }) => ({ scope, key }));
    yield* Effect.forEach(starts, (event) => pending.note(sessionKey(event), event.messageId), { discard: true });
    yield* Effect.forEach(
      events,
      (event) => spool.pack({ event, origin }, held).pipe(Effect.flatMap(sink.send)),
      { discard: true },
    );
    yield* Effect.forEach(starts, (event) => acknowledge(integration, event), { discard: true, concurrency: "unbounded" });
  });

/**
 * One delivery, once. Keyed on the body, which is signed, and on the app's own
 * id where there is one (GitHub's and Linear's are unsigned headers): a replay
 * under another id is a repeat, and so is a re-signed retry under the same id.
 */
const claimKeys = (integration: Integration, request: InboundRequest) =>
  Crypto.sha256Hex(request.body).pipe(
    Effect.map((hash): ReadonlyArray<string> => {
      const id = integration.deliveryId?.(request) ?? "";
      return id === "" ? [`body:${hash}`] : [`body:${hash}`, `id:${id}`];
    }),
  );

const once = <E, R>(
  integration: Integration,
  request: InboundRequest,
  work: (claims: ReadonlyArray<ClaimRef>) => Effect.Effect<void, E, R>,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const store = yield* IdempotencyStore;
      const scope = `delivery:${integration.id}`;
      const keys = yield* claimKeys(integration, request);
      const taken: Array<ClaimRef> = [];
      const release = Effect.suspend(() =>
        Effect.forEach(taken, (ref) => Effect.ignore(store.release(ref)), { discard: true }),
      );
      for (const key of keys) {
        const claim = yield* store.claim({ scope, key, bodyHash: "" }).pipe(Effect.onError(() => release));
        if (claim._tag === "Claimed") {
          taken.push({ scope, key, claimId: claim.claimId });
          continue;
        }
        yield* release;
        // An unfinished first delivery may still fail: have the sender ask again.
        return claim._tag === "Replay" ? accepted : retryLater;
      }
      // Not queued: the sender's next attempt starts over.
      yield* restore(work(taken)).pipe(Effect.onError(() => release));
      // Unrecorded, a repeat is queued again; sessions drop what they have seen.
      yield* Effect.forEach(taken, (ref) => Effect.ignore(store.complete(ref, null)), { discard: true });
      return accepted;
    }),
  );

const process = (integration: Integration, request: InboundRequest, origin: string) =>
  Effect.gen(function* () {
    const special = yield* integration.respond?.(request) ?? Effect.succeed(null);
    if (special !== null) {
      return HttpServerResponse.text(special.body, { status: special.status, contentType: special.contentType });
    }
    const events = yield* integration.decode(request);
    return events.length === 0 ? accepted : yield* once(integration, request, (claims) => accept(integration, events, origin, claims));
  });

export type WebhookServices = EventSpool | Integrations | IdempotencyStore | PendingStarts | WebhookSink;

export const handleWebhook = (
  id: string,
  request: InboundRequest,
  origin: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, WebhookServices> =>
  Effect.gen(function* () {
    const integrations = yield* Integrations;
    const integration = integrations.get(id);
    if (integration === undefined || integration.outboundOnly) return json({ error: `unknown integration ${id}` }, 404);
    return yield* process(integration, request, origin);
  }).pipe(
    Effect.catchTag("InvalidWebhook", (error) => refused(id, error)),
    Effect.catchCause((cause) => Effect.logError(`${id} webhook failed`, cause).pipe(Effect.as(retryLater))),
  );
