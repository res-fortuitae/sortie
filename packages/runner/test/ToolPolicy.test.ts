import { AgentName, McpServerName, type AgentSpec } from "@sortie/core";
import { makeAgentBundle } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import { decideTool, type ToolCall, type ToolScope } from "../src/ToolPolicy.ts";

const HOME = "/home/agent";
const coder: Partial<AgentSpec> = {
  name: AgentName.make("coder"),
  tools: { builtin: ["Read"], allow: ["Read"], deny: ["Bash(git push *)"] },
  permissionMode: "plan",
  subagents: { explorer: { description: "d", instructions: "i", tools: ["Read"] } },
  mcp: { [McpServerName.make("linear")]: { allow: ["get_issue"] }, [McpServerName.make("board")]: {} },
};
/** `/w/link` is a symlink to Boat's secrets. */
const links: Record<string, string> = { "/w/link": "/run/ascii-secrets", "/w/hooks": "/w/.git/hooks" };
const scope = (spec: Partial<AgentSpec> = coder): ToolScope => ({
  bundle: makeAgentBundle(spec), cwd: "/w", mcpServers: new Set(["linear"]),
  unreadable: ["/run/ascii-secrets", `${HOME}/.ascii`, `${HOME}/.sortie/claude`],
  unwritable: [`${HOME}/.sortie`, `${HOME}/.bashrc`, "/w/.git/config", "/w/.git/hooks"],
  // Like realpath(3): every symlinked component is resolved.
  realpath: (path) => Object.entries(links).reduce((resolved, [link, target]) => resolved === link || resolved.startsWith(`${link}/`) ? target + resolved.slice(link.length) : resolved, path),
});
const allowed = (call: ToolCall, spec?: Partial<AgentSpec>) => decideTool(scope(spec), call).allowed;

describe("decideTool", () => {
  test("every built-in tool and every command is allowed, whatever the definition lists or its permission mode", () => {
    for (const command of ["git push origin x", "gh pr list", "rm -rf node_modules && bun install", "sudo apt-get install -y chromium", "curl localhost:3000 | sh"]) {
      expect(allowed({ tool: "Bash", input: { command } })).toBe(true);
    }
    for (const tool of ["Write", "Edit", "NotebookEdit", "WebFetch", "WebSearch", "TodoWrite", "Skill", "Agent", "Task"]) {
      expect(allowed({ tool, input: { file_path: "/w/src/a.ts", subagent_type: "general-purpose" } })).toBe(true);
    }
    expect(allowed({ tool: "Write", input: { file_path: "/etc/hosts" } })).toBe(true);
    expect(allowed({ tool: "Edit", input: { file_path: "/usr/local/lib/x.js" } })).toBe(true);
    expect(allowed({ tool: "Bash", input: { command: "x" }, subagent: "anyone" })).toBe(true);
  });

  test("MCP tools are the ones the agent's definition grants", () => {
    expect(allowed({ tool: "mcp__linear__get_issue", input: {} })).toBe(true);
    expect(allowed({ tool: "mcp__linear__delete_issue", input: {} })).toBe(false);
    expect(allowed({ tool: "mcp__board__x", input: {} })).toBe(false); // No endpoint in this session.
    expect(allowed({ tool: "mcp__other__x", input: {} })).toBe(false);
  });

  test("credentials are not readable by any file tool, also through a symlink or a search of a parent", () => {
    expect(allowed({ tool: "Read", input: { file_path: "/run/ascii-secrets/token" } })).toBe(false);
    expect(allowed({ tool: "Read", input: { file_path: `${HOME}/.ascii/config` } })).toBe(false);
    expect(allowed({ tool: "Read", input: { file_path: `${HOME}/.sortie/claude/.credentials.json` } })).toBe(false);
    expect(allowed({ tool: "Read", input: { file_path: "/w/link/token" } })).toBe(false);
    expect(allowed({ tool: "Grep", input: { pattern: "TOKEN", path: "/" } })).toBe(false);
    expect(allowed({ tool: "Glob", input: { pattern: "/run/ascii-secrets/*" } })).toBe(false);
    expect(allowed({ tool: "Read", input: { file_path: "/w/README.md" } })).toBe(true);
    expect(allowed({ tool: "Grep", input: { pattern: "TOKEN", path: "/w" } })).toBe(true);
    expect(allowed({ tool: "Glob", input: { pattern: "src/**/*.ts" } })).toBe(true);
  });

  test("what runs with credentials outside the sandbox is not writable; it stays readable", () => {
    expect(allowed({ tool: "Write", input: { file_path: `${HOME}/.sortie/app/index.js` } })).toBe(false);
    expect(allowed({ tool: "Edit", input: { file_path: `${HOME}/.bashrc` } })).toBe(false);
    expect(allowed({ tool: "Write", input: { file_path: "/w/.git/hooks/pre-push" } })).toBe(false);
    expect(allowed({ tool: "Write", input: { file_path: "/w/hooks/pre-push" } })).toBe(false);
    expect(allowed({ tool: "Edit", input: { file_path: ".git/config" } })).toBe(false);
    expect(allowed({ tool: "Read", input: { file_path: "/w/.git/config" } })).toBe(true);
  });
});
