/** The MCP servers agents may name, and how the proxy authenticates to them. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpServerName } from "../Agent.ts";

export const McpServerAuth = Schema.TaggedUnion({
  None: {},
  /** A long-lived bearer from the vault (`MCP_SECRETS` bootstraps it). */
  Bearer: { secret: Schema.NonEmptyString },
  /** A configured integration install, refreshed by the control plane. */
  Install: { source: Schema.NonEmptyString, tenantId: Schema.NonEmptyString },
  /** A credential the session's requester supplied, deleted with the session. */
  Session: {},
});
export type McpServerAuth = typeof McpServerAuth.Type;

export const McpServerSpec = Schema.Struct({
  name: McpServerName,
  description: Schema.NonEmptyString,
  /** Streamable HTTP endpoint. Absent: the session supplies it with its credential. */
  url: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^https:\/\//))),
  auth: McpServerAuth,
  /** Only these tools exist for any agent; absent = all. */
  allowTools: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  denyTools: Schema.Array(Schema.NonEmptyString),
});
export type McpServerSpec = typeof McpServerSpec.Type;

export class UnknownMcpServer extends Schema.TaggedError<UnknownMcpServer>()("UnknownMcpServer", {
  server: Schema.String,
}) {}

/** May `tool` of `spec` be used by an agent whose own narrowing is `agentAllow`? */
export const isMcpToolAllowed = (
  spec: McpServerSpec,
  agentAllow: ReadonlyArray<string> | undefined,
  tool: string,
): boolean =>
  !spec.denyTools.includes(tool) &&
  (spec.allowTools === undefined || spec.allowTools.includes(tool)) &&
  (agentAllow === undefined || agentAllow.includes(tool));

export class McpServerRegistry extends Context.Service<
  McpServerRegistry,
  {
    readonly get: (name: string) => Effect.Effect<McpServerSpec, UnknownMcpServer>;
    readonly list: ReadonlyArray<McpServerSpec>;
  }
>()("@sortie/core/McpServerRegistry") {}

export const layerMcpServers = (specs: ReadonlyArray<McpServerSpec>): Layer.Layer<McpServerRegistry> =>
  Layer.succeed(McpServerRegistry, {
    get: (name) => {
      const spec = specs.find((candidate) => candidate.name === name);
      return spec ? Effect.succeed(spec) : Effect.fail(new UnknownMcpServer({ server: name }));
    },
    list: specs,
  });
