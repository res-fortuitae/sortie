/**
 * A generic signed HTTP/JSON integration. Proves the `Integration` seam and
 * drives tests/scripts without Linear.
 *
 * Signing (both directions): `x-sortie-timestamp: <ms>` and
 * `x-sortie-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">`.
 */
import { Crypto, IntegrationError, InvalidWebhook, Requester, RoutingHints, Task } from "@sortie/core";
import type { InboundEvent, InboundRequest, Integration, Reporter, ReporterContext, HttpSettings } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const SOURCE = "http";
export const MAX_SKEW_MS = 5 * 60_000;
export const TIMESTAMP_HEADER = "x-sortie-timestamp";
export const SIGNATURE_HEADER = "x-sortie-signature";
export const ACKNOWLEDGE_TEXT = "Starting a sandbox for this task…";

export class HttpIntegration extends Context.Service<HttpIntegration, Integration>()("HttpIntegration") {}

// ---------------------------------------------------------------------------
// Wire schemas
// ---------------------------------------------------------------------------

export const StartBody = Schema.Struct({
  type: Schema.Literal("start"),
  tenantId: Schema.String,
  sessionId: Schema.String,
  requester: Requester,
  task: Task,
  hints: Schema.optionalKey(RoutingHints),
  callbackUrl: Schema.optionalKey(Schema.String),
});
export type StartBody = typeof StartBody.Type;

export const PromptBody = Schema.Struct({
  type: Schema.Literal("prompt"),
  tenantId: Schema.String,
  sessionId: Schema.String,
  author: Requester,
  body: Schema.String,
});
export type PromptBody = typeof PromptBody.Type;

export const StopBody = Schema.Struct({
  type: Schema.Literal("stop"),
  tenantId: Schema.String,
  sessionId: Schema.String,
});
export type StopBody = typeof StopBody.Type;

/** Body of a request sent *to* `/hooks/http`. */
export const HttpInboundBody = Schema.Union([StartBody, PromptBody, StopBody]);
export type HttpInboundBody = typeof HttpInboundBody.Type;

export const HttpActivity = Schema.Union([
  Schema.Struct({ type: Schema.Literal("thought"), body: Schema.String, ephemeral: Schema.optionalKey(Schema.Boolean) }),
  Schema.Struct({
    type: Schema.Literal("action"),
    action: Schema.String,
    parameter: Schema.String,
    result: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("response"), body: Schema.String }),
  Schema.Struct({ type: Schema.Literal("error"), body: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("auth"),
    url: Schema.String,
    providerName: Schema.String,
    body: Schema.String,
    userId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("link"), label: Schema.String, url: Schema.String }),
]);
export type HttpActivity = typeof HttpActivity.Type;

/** Body the integration POSTs to a session's `callbackUrl`. */
export const HttpCallbackBody = Schema.Struct({
  sessionId: Schema.String,
  activity: HttpActivity,
});
export type HttpCallbackBody = typeof HttpCallbackBody.Type;

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

/** The `x-sortie-signature` header value for `body` sent at `timestampMs`. */
export const signHttpRequest = (secret: string, body: string, timestampMs: number): Effect.Effect<string> =>
  Crypto.hmacSha256Hex(secret, `${timestampMs}.${body}`).pipe(Effect.map((hex) => `sha256=${hex}`));

/** Both signing headers for `body`, stamped with the current clock. */
export const signedHeaders = (secret: string, body: string): Effect.Effect<Record<string, string>> =>
  Effect.gen(function* () {
    const timestamp = yield* Clock.currentTimeMillis;
    const signature = yield* signHttpRequest(secret, body, timestamp);
    return { [TIMESTAMP_HEADER]: String(timestamp), [SIGNATURE_HEADER]: signature };
  });

const invalid = (reason: string) => new InvalidWebhook({ reason });

/** Verify the signature headers of a request; fails with `InvalidWebhook`. */
export const verifyHttpRequest = (
  secret: string,
  headers: Headers,
  body: string,
): Effect.Effect<void, InvalidWebhook> =>
  Effect.gen(function* () {
    const timestamp = headers.get(TIMESTAMP_HEADER);
    const signature = headers.get(SIGNATURE_HEADER);
    if (!timestamp || !/^\d+$/.test(timestamp)) return yield* invalid(`missing or invalid ${TIMESTAMP_HEADER}`);
    if (!signature || !signature.startsWith("sha256=")) return yield* invalid(`missing or invalid ${SIGNATURE_HEADER}`);
    const now = yield* Clock.currentTimeMillis;
    if (Math.abs(now - Number(timestamp)) > MAX_SKEW_MS) return yield* invalid("timestamp outside the allowed window");
    const ok = yield* Crypto.verifyHmacSha256Hex(secret, `${timestamp}.${body}`, signature.slice("sha256=".length));
    if (!ok) return yield* invalid("bad signature");
  });

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

export const toEvent = (body: HttpInboundBody): InboundEvent => {
  const ref = { source: SOURCE, tenantId: body.tenantId, externalSessionId: body.sessionId };
  switch (body.type) {
    case "start":
      return {
        _tag: "SessionStarted",
        ...ref,
        requester: body.requester,
        task: body.task,
        hints: body.hints ?? {},
        meta: body.callbackUrl !== undefined ? { callbackUrl: body.callbackUrl } : {},
      };
    case "prompt":
      return { _tag: "UserPrompted", ...ref, author: body.author, body: body.body };
    case "stop":
      return { _tag: "StopRequested", ...ref };
  }
};

export const decodeHttpRequest = (
  secret: string,
  request: InboundRequest,
): Effect.Effect<ReadonlyArray<InboundEvent>, InvalidWebhook> =>
  Effect.gen(function* () {
    yield* verifyHttpRequest(secret, request.headers, request.body);
    const json = yield* Effect.try({
      try: (): unknown => JSON.parse(request.body),
      catch: () => invalid("body is not valid JSON"),
    });
    const body = yield* Schema.decodeUnknownEffect(HttpInboundBody)(json).pipe(
      Effect.mapError((e) => invalid(`malformed body: ${e.message}`)),
    );
    return [toEvent(body)];
  });

// ---------------------------------------------------------------------------
// Layer
// ---------------------------------------------------------------------------

const fail = (message: string) => new IntegrationError({ integration: SOURCE, message });

export const layerHttp = (settings: HttpSettings): Layer.Layer<HttpIntegration, never, HttpClient.HttpClient> =>
  Layer.effect(
    HttpIntegration,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const secret = () => Redacted.value(settings.keys[0].secret);

      const send = (
        meta: Readonly<Record<string, string>>,
        sessionId: string,
        activity: HttpActivity,
      ): Effect.Effect<void, IntegrationError> =>
        Effect.gen(function* () {
          const callbackUrl = meta["callbackUrl"];
          if (!callbackUrl) return;
          const payload: HttpCallbackBody = { sessionId, activity };
          const body = JSON.stringify(payload);
          const headers = yield* signedHeaders(secret(), body);
          const request = HttpClientRequest.post(callbackUrl).pipe(
            HttpClientRequest.setHeaders(headers),
            HttpClientRequest.bodyText(body, "application/json"),
          );
          const response = yield* client
            .execute(request)
            .pipe(Effect.mapError((e) => fail(`callback: ${e.message}`)));
          if (response.status < 200 || response.status >= 300) {
            return yield* fail(`callback: HTTP ${response.status}`);
          }
        });

      const reporter = (context: ReporterContext): Reporter => {
        const post = (activity: HttpActivity) => send(context.meta, context.externalSessionId, activity);
        return {
          thought: (body, options) =>
            post({ type: "thought", body, ...(options?.ephemeral !== undefined ? { ephemeral: options.ephemeral } : {}) }),
          action: (action, parameter, result) =>
            post({ type: "action", action, parameter, ...(result !== undefined ? { result } : {}) }),
          response: (body) => post({ type: "response", body }),
          error: (body) => post({ type: "error", body }),
          requestAuth: (prompt) =>
            post({
              type: "auth",
              url: prompt.url,
              providerName: prompt.providerName,
              body: prompt.body,
              ...(prompt.userId !== undefined ? { userId: prompt.userId } : {}),
            }),
          addLink: (link) => post({ type: "link", label: link.label, url: link.url }),
        };
      };

      return HttpIntegration.of({
        id: SOURCE,
        decode: (request) => decodeHttpRequest(secret(), request),
        acknowledge: (event) =>
          send(event.meta, event.externalSessionId, { type: "thought", body: ACKNOWLEDGE_TEXT }),
        reporter,
      });
    }),
  );
