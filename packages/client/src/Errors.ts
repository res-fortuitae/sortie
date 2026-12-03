/** Error answers of `/v1`: `{ "error": "<code>", "message": … }` with the matching status. */
import * as Schema from "effect/Schema";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import { SignatureFailure } from "./Signature.ts";

const message = Schema.String;

export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()("unauthenticated", {
  message,
  reason: SignatureFailure,
}) {}

export class MalformedRequest extends Schema.TaggedError<MalformedRequest>()("malformed_request", {
  message,
  /** Where, never what: values may be secrets. */
  paths: Schema.Array(Schema.String),
}) {}

export class PayloadTooLarge extends Schema.TaggedError<PayloadTooLarge>()("payload_too_large", {
  message,
  maxBytes: Schema.Int,
}) {}

/** Try again: storage or the session host could not be reached. */
export class Unavailable extends Schema.TaggedError<Unavailable>()("unavailable", {
  message,
  retryAfterSeconds: Schema.Int,
}) {}

export class RequesterNotAllowed extends Schema.TaggedError<RequesterNotAllowed>()("requester_not_allowed", {
  message,
  requester: Schema.String,
}) {}

export class AgentNotFound extends Schema.TaggedError<AgentNotFound>()("unknown_agent", {
  message,
  agent: Schema.String,
  known: Schema.Array(Schema.String),
}) {}

export class RepositoryNotAllowed extends Schema.TaggedError<RepositoryNotAllowed>()("repository_not_allowed", {
  message,
  repository: Schema.String,
}) {}

export const UrlRefusal = Schema.Literals(["malformed", "not_https", "credentials", "private_host", "not_listed"]);
export type UrlRefusal = typeof UrlRefusal.Type;

export class CallbackNotAllowed extends Schema.TaggedError<CallbackNotAllowed>()("callback_host_not_allowed", {
  message,
  reason: UrlRefusal,
}) {}

export class McpServerNotAllowed extends Schema.TaggedError<McpServerNotAllowed>()("mcp_server_not_allowed", {
  message,
  server: Schema.String,
}) {}

/** Too many sessions between a person and this one. */
export class DepthExceeded extends Schema.TaggedError<DepthExceeded>()("depth_exceeded", {
  message,
  depth: Schema.Int,
  maxDepth: Schema.Int,
}) {}

export class KeyReused extends Schema.TaggedError<KeyReused>()("idempotency_key_reused", { message }) {}

/** The first request with this key is still running. */
export class RequestInProgress extends Schema.TaggedError<RequestInProgress>()("request_in_progress", {
  message,
  retryAfterSeconds: Schema.Int,
}) {}

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()("session_not_found", {
  message,
  sessionId: Schema.String,
}) {}

/** Ended, and its agent does not allow revival. */
export class SessionClosed extends Schema.TaggedError<SessionClosed>()("session_closed", {
  message,
  sessionId: Schema.String,
}) {}

export class ConcurrencyLimit extends Schema.TaggedError<ConcurrencyLimit>()("concurrency_limit", {
  message,
  retryAfterSeconds: Schema.Int,
}) {}

const code = { _tag: "error" } as const;
const retryBody = <const Tag extends string>(tag: Tag) =>
  Schema.Struct({ error: Schema.Literal(tag), message, retryAfterSeconds: Schema.Int });
const retryHeaders = { "retry-after": Schema.Int };

/** The classes above as they appear on the wire. */
export const Wire = {
  Unauthenticated: Unauthenticated.pipe(Schema.encodeKeys(code), HttpApiSchema.status(401)),
  MalformedRequest: MalformedRequest.pipe(Schema.encodeKeys(code), HttpApiSchema.status(400)),
  PayloadTooLarge: PayloadTooLarge.pipe(Schema.encodeKeys(code), HttpApiSchema.status(413)),
  RequesterNotAllowed: RequesterNotAllowed.pipe(Schema.encodeKeys(code), HttpApiSchema.status(403)),
  AgentNotFound: AgentNotFound.pipe(Schema.encodeKeys(code), HttpApiSchema.status(422)),
  RepositoryNotAllowed: RepositoryNotAllowed.pipe(Schema.encodeKeys(code), HttpApiSchema.status(422)),
  CallbackNotAllowed: CallbackNotAllowed.pipe(Schema.encodeKeys(code), HttpApiSchema.status(422)),
  McpServerNotAllowed: McpServerNotAllowed.pipe(Schema.encodeKeys(code), HttpApiSchema.status(422)),
  DepthExceeded: DepthExceeded.pipe(Schema.encodeKeys(code), HttpApiSchema.status(422)),
  KeyReused: KeyReused.pipe(Schema.encodeKeys(code), HttpApiSchema.status(409)),
  RequestInProgress: RequestInProgress.pipe(Schema.encodeKeys(code), HttpApiSchema.status(409)),
  SessionNotFound: SessionNotFound.pipe(Schema.encodeKeys(code), HttpApiSchema.status(404)),
  SessionClosed: SessionClosed.pipe(Schema.encodeKeys(code), HttpApiSchema.status(409)),
  Unavailable: Unavailable.pipe(
    HttpApiSchema.encodeToWithHeaders(
      { body: retryBody("unavailable").pipe(HttpApiSchema.status(503)), headers: retryHeaders },
      {
        decode: ({ body }) => new Unavailable(body),
        encode: ({ message, retryAfterSeconds }) => ({
          body: { error: "unavailable" as const, message, retryAfterSeconds },
          headers: { "retry-after": retryAfterSeconds },
        }),
      },
    ),
  ),
  ConcurrencyLimit: ConcurrencyLimit.pipe(
    HttpApiSchema.encodeToWithHeaders(
      { body: retryBody("concurrency_limit").pipe(HttpApiSchema.status(429)), headers: retryHeaders },
      {
        decode: ({ body }) => new ConcurrencyLimit(body),
        encode: ({ message, retryAfterSeconds }) => ({
          body: { error: "concurrency_limit" as const, message, retryAfterSeconds },
          headers: { "retry-after": retryAfterSeconds },
        }),
      },
    ),
  ),
};
