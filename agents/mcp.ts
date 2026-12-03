/** The MCP servers agents may name in `mcp`. Credentials live in the vault, never here. */
import { McpServerSpec } from "@sortie/core";
import * as Schema from "effect/Schema";

const server = (input: typeof McpServerSpec.Encoded): McpServerSpec => Schema.decodeSync(McpServerSpec)(input);

export const mcpServers: ReadonlyArray<McpServerSpec> = [
  server({
    name: "linear",
    description: "Linear issues and comments.",
    url: "https://mcp.linear.app/mcp",
    auth: { _tag: "Bearer", secret: "linear" },
    denyTools: [],
  }),
  server({
    name: "board",
    description: "The requester's task board; endpoint and credential come with the session.",
    auth: { _tag: "Session" },
    denyTools: [],
  }),
];
