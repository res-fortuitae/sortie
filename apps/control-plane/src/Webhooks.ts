/**
 * The webhook edge: verify, drop repeats, queue, answer. Nothing here waits
 * for a session.
 */
import {
  IdempotencyStore,
  type InboundEvent,
  type InboundRequest,
  Integrations,
  type Integration,
  type InvalidWebhook,
  type QueueMessage,
  sessionKey,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";

/** Integrations must acknowledge within their app's deadline (Linear: 10s). */
export const ACKNOWLEDGE_TIMEOUT = "4 seconds";

/** The event was not queued; the sender must repeat it. */
export class QueueUnavailable extends Schema.TaggedError<QueueUnavailable>()("QueueUnavailable", {
  message: Schema.String,
}) {}

/** Where accepted events go, and how to go on after the answer. */
export class WebhookSink extends Context.Service<
  WebhookSink,
  {
    readonly send: (message: QueueMessage) => Effect.Effect<void, QueueUnavailable>;
    readonly later: (effect: Effect.Effect<void>) => Effect.Effect<void>;
  }
>()("@sortie/control-plane/WebhookSink") {}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers });

const refused = (id: string, error: InvalidWebhook) =>
  Effect.logWarning(`rejected ${id} webhook: ${error.reason}`).pipe(
    // Never the reason of a failed signature.
    Effect.as(
      error.code === "malformed" ? json({ error: error.reason }, 400) : json({ error: error.code ?? "unauthenticated" }, 401),
    ),
  );

const retryLater = json({ error: "try again" }, 503, { "retry-after": "5" });

const accept = (integration: Integration, events: ReadonlyArray<InboundEvent>, origin: string) =>
  Effect.gen(function* () {
    const sink = yield* WebhookSink;
    yield* Effect.forEach(events, (event) => sink.send({ event, origin }), { discard: true });
    yield* sink.later(
      Effect.forEach(
        events,
        (event) =>
          event._tag !== "SessionStarted"
            ? Effect.void
            : Effect.suspend(() => integration.acknowledge(event)).pipe(
                Effect.timeout(ACKNOWLEDGE_TIMEOUT),
                Effect.catchCause((cause) => Effect.logWarning(`acknowledge failed for ${sessionKey(event)}`, cause)),
              ),
        { discard: true, concurrency: "unbounded" },
      ),
    );
    return json({ accepted: events.length });
  });

const process = (integration: Integration, request: InboundRequest, origin: string) =>
  Effect.gen(function* () {
    const special = yield* integration.respond?.(request) ?? Effect.succeed(null);
    if (special !== null) {
      return HttpServerResponse.text(special.body, { status: special.status, contentType: special.contentType });
    }
    const events = yield* integration.decode(request);
    const key = integration.deliveryId?.(request);
    if (key === undefined || key === "") return yield* accept(integration, events, origin);

    const store = yield* IdempotencyStore;
    const scope = `delivery:${integration.id}`;
    const claim = yield* store.claim({ scope, key, bodyHash: "" });
    switch (claim._tag) {
      case "Replay":
        return json({ accepted: 0, duplicate: true });
      case "InProgress":
        // The first one may still fail: have the sender ask again.
        return retryLater;
      case "Claimed": {
        const ref = { scope, key, claimId: claim.claimId };
        const response = yield* accept(integration, events, origin).pipe(
          Effect.onError(() => Effect.ignore(store.release(ref))),
        );
        // Unrecorded, a repeat is queued again; sessions drop what they have seen.
        yield* store.complete(ref, null).pipe(Effect.ignore);
        return response;
      }
    }
  });

export const handleWebhook = (
  id: string,
  request: InboundRequest,
  origin: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, Integrations | IdempotencyStore | WebhookSink> =>
  Effect.gen(function* () {
    const integrations = yield* Integrations;
    const integration = integrations.get(id);
    if (integration === undefined) return json({ error: `unknown integration ${id}` }, 404);
    return yield* process(integration, request, origin);
  }).pipe(
    Effect.catchTag("InvalidWebhook", (error) => refused(id, error)),
    Effect.catchCause((cause) => Effect.logError(`${id} webhook failed`, cause).pipe(Effect.as(retryLater))),
  );
