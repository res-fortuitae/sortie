/** The MCP servers agents may name in `mcp`. Credentials live in the vault, never here. */
import { McpServerSpec } from "@sortie/core";
import * as Schema from "effect/Schema";

const server = (input: typeof McpServerSpec.Encoded): McpServerSpec => Schema.decodeSync(McpServerSpec)(input);

export const githubReadTools = ["list_pull_requests", "get_pull_request", "list_pull_request_files", "list_issues", "get_issue", "list_comments"];

export const mcpServers: ReadonlyArray<McpServerSpec> = [
  server({
    name: "linear",
    description: "Linear issues and comments.",
    url: "https://mcp.linear.app/mcp",
    auth: { _tag: "Install", source: "linear", tenantId: "00000000-0000-4000-8000-000000000000" },
    denyTools: [],
  }),
  server({
    name: "github",
    description: "GitHub PRs and issues in the live session repository; served inside the control plane.",
    auth: { _tag: "None" },
    denyTools: [],
  }),
  server({
    name: "board",
    description: "The requester's task board; endpoint and credential come with the session.",
    auth: { _tag: "Session" },
    denyTools: [],
  }),
];
