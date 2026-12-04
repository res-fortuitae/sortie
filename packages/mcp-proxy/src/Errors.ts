/** Failures of the proxy. None carries a cause: an HTTP error holds the request, and so the credential. */
import * as Schema from "effect/Schema";

export class McpRouteNotFound extends Schema.TaggedError<McpRouteNotFound>()("McpRouteNotFound", {}) {}

export class McpMethodNotAllowed extends Schema.TaggedError<McpMethodNotAllowed>()("McpMethodNotAllowed", {}) {}

/** Not in the registry, or not granted to the session's agent. */
export class McpServerNotAllowed extends Schema.TaggedError<McpServerNotAllowed>()("McpServerNotAllowed", {}) {}

export class McpCredentialUnavailable extends Schema.TaggedError<McpCredentialUnavailable>()(
  "McpCredentialUnavailable",
  {},
) {}

/** No endpoint, an unusable one, or a session credential minted for a different one. */
export class McpEndpointInvalid extends Schema.TaggedError<McpEndpointInvalid>()("McpEndpointInvalid", {}) {}

export class McpRequestInvalid extends Schema.TaggedError<McpRequestInvalid>()("McpRequestInvalid", {
  reason: Schema.Literals([
    "body",
    "content-encoding",
    "duplicate-key",
    "envelope",
    "header",
    "json",
    "method",
    "tool-call",
  ]),
}) {}

export class McpRequestContentType extends Schema.TaggedError<McpRequestContentType>()("McpRequestContentType", {}) {}

export class McpRequestTooLarge extends Schema.TaggedError<McpRequestTooLarge>()("McpRequestTooLarge", {
  maxBytes: Schema.Int,
}) {}

export class McpRequestTimeout extends Schema.TaggedError<McpRequestTimeout>()("McpRequestTimeout", {}) {}

/** The `Mcp-Session-Id` was not issued to this session for this server. */
export class McpSessionMismatch extends Schema.TaggedError<McpSessionMismatch>()("McpSessionMismatch", {}) {}

export class McpUpstreamFailed extends Schema.TaggedError<McpUpstreamFailed>()("McpUpstreamFailed", {
  reason: Schema.Literals([
    "content-type",
    "json",
    "redirect",
    "session-id",
    "status",
    "too-large",
    "transport",
  ]),
}) {}

export class McpUpstreamTimeout extends Schema.TaggedError<McpUpstreamTimeout>()("McpUpstreamTimeout", {}) {}

/** The upstream answered with an HTTP error; its body is never forwarded. */
export class McpUpstreamStatus extends Schema.TaggedError<McpUpstreamStatus>()("McpUpstreamStatus", {
  status: Schema.Int,
}) {}
