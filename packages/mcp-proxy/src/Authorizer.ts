import { type McpDecision, McpServerName, SessionMcpCredential, type SessionKey } from "@sortie/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/** What a live session may do here. A server absent from `servers` does not exist for it. */
export const McpGrant = Schema.Struct({
  servers: Schema.Record(
    McpServerName,
    Schema.Struct({
      /** The agent's own narrowing; absent = everything the registry grants. */
      allow: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    }),
  ),
  /** 0 for a session a person started; one more for each session that requested another. */
  depth: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  credentials: Schema.Record(McpServerName, SessionMcpCredential),
});
export type McpGrant = typeof McpGrant.Type;

/** Wrong bearer, unknown session, or a session that is no longer live. */
export class McpSessionRefused extends Schema.TaggedError<McpSessionRefused>()("McpSessionRefused", {}) {}

/** The session could not be consulted. */
export class McpAuthorizerUnavailable extends Schema.TaggedError<McpAuthorizerUnavailable>()(
  "McpAuthorizerUnavailable",
  {},
) {}

export interface McpAuditEntry {
  readonly server: McpServerName;
  readonly tool: string;
  readonly decision: McpDecision;
}

/** Where every tool call is recorded, before it is forwarded. */
export class McpAudit extends Context.Service<
  McpAudit,
  {
    /** Never fails: an unavailable log is itself logged. */
    readonly record: (sessionKey: SessionKey, entries: ReadonlyArray<McpAuditEntry>) => Effect.Effect<void>;
  }
>()("@sortie/mcp-proxy/McpAudit") {}

export class McpSessionAuthorizer extends Context.Service<
  McpSessionAuthorizer,
  {
    readonly authorize: (
      sessionKey: SessionKey,
      bearer: Redacted.Redacted<string>,
    ) => Effect.Effect<McpGrant, McpSessionRefused | McpAuthorizerUnavailable>;
  }
>()("@sortie/mcp-proxy/McpSessionAuthorizer") {}
