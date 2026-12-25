/** The MCP servers agents may name in `mcp`. Credentials live in the vault, never here. */
import { McpServerSpec } from "@sortie/core";
import * as Schema from "effect/Schema";

const server = (input: typeof McpServerSpec.Encoded): McpServerSpec => Schema.decodeSync(McpServerSpec)(input);

/** Read-only GitHub tools. `repository` reaches only what the agent's own `repositories` cover. */
export const githubReadTools = ["get_repository", "list_repository_files", "get_file_contents", "list_pull_requests", "get_pull_request", "list_pull_request_files", "list_issues", "get_issue", "list_comments"];

/** `linearWorkspace`: the workspace whose app install the `linear` server uses. */
export const mcpServers = (linearWorkspace: string): ReadonlyArray<McpServerSpec> => [
  server({
    name: "linear",
    description: "Linear issues and comments.",
    url: "https://mcp.linear.app/mcp",
    auth: { _tag: "Install", source: "linear", tenantId: linearWorkspace },
    denyTools: [],
  }),
  server({
    name: "github",
    description: "GitHub PRs, issues and files of the live session repository, and reads of the repositories the agent is configured for; served inside the control plane.",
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
