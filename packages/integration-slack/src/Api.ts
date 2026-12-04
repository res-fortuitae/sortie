/** The Slack Web API methods the integration uses, for one workspace (the bot token of the settings). */
import { IntegrationError } from "@sortie/core";
import type { SlackSettings } from "@sortie/core";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { SOURCE } from "./Webhook.ts";

/** Every method called, with the bot scopes it needs. `manifest.json` is tested against this. */
export const METHOD_SCOPES = {
  "chat.postMessage": ["chat:write"],
  "chat.update": ["chat:write"],
  "agents.sessions.setStatus": ["chat:write"],
  "conversations.replies": ["channels:history", "groups:history", "im:history"],
} as const;
export type SlackMethod = keyof typeof METHOD_SCOPES | "response_url";

export class SlackRateLimited extends Schema.TaggedError<SlackRateLimited>()("SlackRateLimited", {
  method: Schema.String,
  retryAfterMs: Schema.Finite,
}) {}

/** `ok: false`. */
export class SlackRejected extends Schema.TaggedError<SlackRejected>()("SlackRejected", {
  method: Schema.String,
  code: Schema.String,
}) {}

/** No usable answer: network failure, 5xx, timeout, unexpected body. */
export class SlackUnavailable extends Schema.TaggedError<SlackUnavailable>()("SlackUnavailable", {
  method: Schema.String,
  reason: Schema.String,
}) {}

export type SlackError = SlackRateLimited | SlackRejected | SlackUnavailable;

export const CALL_TIMEOUT = "10 seconds";
/** Used when a 429 carries no usable `Retry-After`. */
export const DEFAULT_RETRY_AFTER_MS = 30_000;

const GONE: ReadonlySet<string> = new Set([
  "channel_not_found",
  "is_archived",
  "thread_not_found",
  "cannot_reply_to_message",
  "restricted_action_thread_locked",
]);
/** Slack's side, or an owner who can fix it (a rotated token) before the outbox gives up. */
const RETRYABLE: ReadonlySet<string> = new Set([
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
  "team_added_to_org",
  "org_login_required",
  "invalid_auth",
  "token_expired",
  "token_revoked",
  "missing_scope",
  "not_in_channel",
]);

export const toIntegrationError = (error: SlackError): IntegrationError => {
  switch (error._tag) {
    case "SlackRateLimited":
      return new IntegrationError({
        integration: SOURCE,
        message: `${error.method}: rate limited`,
        retryable: true,
        retryAfterMs: error.retryAfterMs,
      });
    case "SlackRejected":
      return new IntegrationError({
        integration: SOURCE,
        message: `${error.method}: ${error.code}`,
        retryable: RETRYABLE.has(error.code),
        ...(GONE.has(error.code) ? { gone: true } : {}),
      });
    case "SlackUnavailable":
      return new IntegrationError({ integration: SOURCE, message: `${error.method}: ${error.reason}`, retryable: true });
  }
};

export type Block = Schema.JsonObject;

export interface OutgoingMessage {
  readonly channel: string;
  readonly threadTs?: string;
  /** mrkdwn, already escaped. With `blocks`, the notification text. */
  readonly text: string;
  readonly blocks?: ReadonlyArray<Block>;
}

/** `closed` is never set: a thread always accepts another message. */
export type SessionStatus = "processing" | "active" | "suspended";

export interface ThreadRef {
  readonly channel: string;
  readonly threadTs: string;
}

const Reply = Schema.Struct({
  ts: Schema.String,
  user: Schema.optionalKey(Schema.String),
  bot_id: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
});
export type Reply = typeof Reply.Type;

const Outcome = Schema.Struct({ ok: Schema.Boolean, error: Schema.optionalKey(Schema.String) });
const Posted = Schema.Struct({ ts: Schema.String });
const Replies = Schema.Struct({ messages: Schema.Array(Reply) });
const Empty = Schema.Struct({});

export class SlackApi extends Context.Service<
  SlackApi,
  {
    readonly postMessage: (message: OutgoingMessage) => Effect.Effect<{ readonly ts: string }, SlackError>;
    readonly updateMessage: (message: OutgoingMessage & { readonly ts: string }) => Effect.Effect<void, SlackError>;
    readonly setStatus: (
      thread: ThreadRef,
      status: SessionStatus,
      created?: { readonly title: string; readonly initiator: string },
    ) => Effect.Effect<void, SlackError>;
    /** The oldest messages of a thread, the root first. */
    readonly replies: (thread: ThreadRef, limit: number) => Effect.Effect<ReadonlyArray<Reply>, SlackError>;
    /** An ephemeral answer to a slash command, through its `response_url`. */
    readonly respond: (responseUrl: string, text: string) => Effect.Effect<void, SlackError>;
  }
>()("@sortie/integration-slack/SlackApi") {}

const retryAfterMs = (header: string | undefined): number => {
  const seconds = Number(header);
  return header !== undefined && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_RETRY_AFTER_MS;
};

const TITLE_MAX = 200;

export const layerSlackApi = (
  settings: Pick<SlackSettings, "apiUrl" | "botToken">,
): Layer.Layer<SlackApi, never, HttpClient.HttpClient> =>
  Layer.effect(
    SlackApi,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const base = settings.apiUrl.replace(/\/+$/, "");
      const url = (method: keyof typeof METHOD_SCOPES) => `${base}/${method}`;

      const send = (method: SlackMethod, request: HttpClientRequest.HttpClientRequest): Effect.Effect<string, SlackError> =>
        Effect.gen(function* () {
          // Neither the request nor the error of the client is quoted: both can carry the token or a response_url.
          const unavailable = (reason: string) => new SlackUnavailable({ method, reason });
          const response = yield* client
            .execute(request)
            .pipe(Effect.mapError(() => unavailable("request failed")));
          if (response.status === 429) {
            return yield* new SlackRateLimited({ method, retryAfterMs: retryAfterMs(response.headers["retry-after"]) });
          }
          if (response.status < 200 || response.status >= 300) return yield* unavailable(`HTTP ${response.status}`);
          return yield* response.text.pipe(Effect.mapError(() => unavailable("unreadable response")));
        }).pipe(
          Effect.timeoutOrElse({
            duration: CALL_TIMEOUT,
            orElse: () => Effect.fail(new SlackUnavailable({ method, reason: "timed out" })),
          }),
        );

      const call = <A, I>(
        method: keyof typeof METHOD_SCOPES,
        schema: Schema.Codec<A, I>,
        request: HttpClientRequest.HttpClientRequest,
      ): Effect.Effect<A, SlackError> =>
        Effect.gen(function* () {
          const text = yield* send(method, HttpClientRequest.bearerToken(request, settings.botToken));
          const unexpected = () => new SlackUnavailable({ method, reason: "unexpected response" });
          const outcome = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Outcome))(text).pipe(
            Effect.mapError(unexpected),
          );
          if (!outcome.ok) {
            const code = outcome.error ?? "unknown_error";
            return yield* code === "ratelimited" || code === "rate_limited"
              ? new SlackRateLimited({ method, retryAfterMs: DEFAULT_RETRY_AFTER_MS })
              : new SlackRejected({ method, code });
          }
          return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(Effect.mapError(unexpected));
        });

      const post = <A, I>(
        method: keyof typeof METHOD_SCOPES,
        schema: Schema.Codec<A, I>,
        body: Schema.JsonObject,
      ) => call(method, schema, HttpClientRequest.post(url(method)).pipe(HttpClientRequest.bodyJsonUnsafe(body)));

      const content = (message: OutgoingMessage): Schema.JsonObject => ({
        channel: message.channel,
        text: message.text,
        link_names: false,
        ...(message.blocks === undefined ? {} : { blocks: message.blocks }),
      });

      return SlackApi.of({
        postMessage: (message) =>
          post("chat.postMessage", Posted, {
            ...content(message),
            unfurl_links: false,
            unfurl_media: false,
            ...(message.threadTs === undefined ? {} : { thread_ts: message.threadTs }),
          }),
        // `parse` defaults to `client` here, unlike chat.postMessage.
        updateMessage: (message) =>
          post("chat.update", Empty, { ...content(message), ts: message.ts, parse: "none" }).pipe(Effect.asVoid),
        setStatus: (thread, status, created) =>
          post("agents.sessions.setStatus", Empty, {
            channel_id: thread.channel,
            thread_ts: thread.threadTs,
            status,
            ...(created === undefined
              ? {}
              : { title: created.title.slice(0, TITLE_MAX), initiator_user_id: created.initiator }),
          }).pipe(Effect.asVoid),
        replies: (thread, limit) =>
          call(
            "conversations.replies",
            Replies,
            HttpClientRequest.get(url("conversations.replies"), {
              urlParams: { channel: thread.channel, ts: thread.threadTs, limit: String(limit) },
            }),
          ).pipe(Effect.map((body) => body.messages)),
        respond: (responseUrl, text) =>
          send(
            "response_url",
            HttpClientRequest.post(responseUrl).pipe(
              HttpClientRequest.bodyJsonUnsafe({ response_type: "ephemeral", text }),
            ),
          ).pipe(Effect.asVoid),
      });
    }),
  );

/** Give up early, as if Slack had not answered. */
export const within =
  (duration: Duration.Input, method: string) =>
  <A, R>(effect: Effect.Effect<A, SlackError, R>): Effect.Effect<A, SlackError, R> =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () => Effect.fail(new SlackUnavailable({ method, reason: "timed out" })),
      }),
    );
