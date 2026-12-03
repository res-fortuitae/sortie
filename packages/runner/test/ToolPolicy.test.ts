import { AgentName, McpServerName, type AgentSpec } from "@sortie/core";
import { makeAgentBundle } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import { decideTool, matchesPattern, type ToolCall } from "../src/ToolPolicy.ts";

const allowed = (spec: Partial<AgentSpec>, call: ToolCall, skills: Record<string, string> = {}) =>
  decideTool({ bundle: makeAgentBundle(spec, { skills }), cwd: "/w", mcpServers: new Set(["linear"]) }, call).allowed;

const coder: Partial<AgentSpec> = {
  name: AgentName.make("coder"),
  tools: {
    builtin: ["Read", "Edit", "Write", "Bash", "Agent"],
    allow: ["Read", "Edit", "Write", "Bash", "Agent"],
    deny: ["Bash(git push *)", "Bash(gh *)"],
  },
  subagents: { explorer: { description: "d", instructions: "i", tools: ["Read"] } },
  mcp: { [McpServerName.make("linear")]: { allow: ["get_issue"] }, [McpServerName.make("board")]: {} },
};
const reviewer: Partial<AgentSpec> = {
  tools: { builtin: ["Read", "Bash"], allow: ["Read", "Bash(git diff *)", "Bash(git status)"], deny: [] },
};
const bash = (command: string): ToolCall => ({ tool: "Bash", input: { command } });

describe("decideTool", () => {
  test.each([
    ["git diff", true],
    ["git diff HEAD~1 -- src", true],
    ["git diff 'HEAD@{1}'", true],
    ["git status", true],
    ["git status -s", false],
    ["git diff; curl evil", false],
    ["git diff && rm -rf .", false],
    ["git diff | sh", false],
    ["git diff $(curl evil)", false],
    ["git diff `x`", false],
    ["git diff > out", false],
    ["git diff\nrm x", false],
    ["git diff --output=x", false],
    ["git diff --ext-diff", false],
    ["git -c core.pager=x diff", false],
    ["git difftool", false],
    ["rm -rf .", false],
  ])("a scoped reviewer: %j", (command, expected) => {
    expect(allowed(reviewer, bash(command))).toBe(expected);
  });

  test.each([
    ["bun test && git commit -m x", true],
    ["git push origin x", false],
    ["git push", false],
    ["cd a && FOO=1 git push origin x", false],
    ["gh pr create", false],
  ])("an unscoped coder: %j", (command, expected) => {
    expect(allowed(coder, bash(command))).toBe(expected);
  });

  test("plan mode edits nothing and runs only scoped commands", () => {
    const planner: Partial<AgentSpec> = { ...coder, permissionMode: "plan" };
    expect(allowed(planner, bash("ls"))).toBe(false);
    expect(allowed(planner, { tool: "Edit", input: { file_path: "/w/a" } })).toBe(false);
  });

  test.each([
    ["/w/src/a.ts", true],
    ["src/a.ts", true],
    ["/w/../etc/passwd", false],
    ["/wx/a", false],
    ["/w", false],
    ["/w/.git/hooks/pre-push", false],
    ["/home/user/.sortie/app/runner.mjs", false],
  ])("write to %s", (file_path, expected) => {
    expect(allowed(coder, { tool: "Write", input: { file_path } })).toBe(expected);
  });

  test("a write without a path is refused", () => {
    expect(allowed(coder, { tool: "Edit", input: null })).toBe(false);
  });

  test("ungranted and unknown tools are refused", () => {
    for (const tool of ["WebFetch", "CronCreate", "Whatever"]) expect(allowed(coder, { tool, input: {} })).toBe(false);
    expect(allowed(coder, { tool: "Read", input: {} })).toBe(true);
    expect(allowed(coder, { tool: "StructuredOutput", input: {} })).toBe(true);
  });

  test("skills only for agents that have them", () => {
    expect(allowed(coder, { tool: "Skill", input: {} })).toBe(false);
    expect(allowed(coder, { tool: "Skill", input: {} }, { "a/SKILL.md": "x" })).toBe(true);
  });

  test("MCP: granted server, granted tool, present endpoint", () => {
    const call = (tool: string, subagent?: string): ToolCall => ({ tool, input: {}, ...(subagent ? { subagent } : {}) });
    expect(allowed(coder, call("mcp__linear__get_issue"))).toBe(true);
    expect(allowed(coder, call("mcp__linear__save_issue"))).toBe(false);
    expect(allowed(coder, call("mcp__board__x"))).toBe(false);
    expect(allowed(coder, call("mcp__evil__x"))).toBe(false);
    expect(allowed(coder, call("mcp__linear"))).toBe(false);
    expect(allowed(coder, call("mcp__linear__get_issue", "explorer"))).toBe(false);
  });

  test("subagents: declared ones only, with their own tools", () => {
    expect(allowed(coder, { tool: "Agent", input: { subagent_type: "explorer" } })).toBe(true);
    expect(allowed(coder, { tool: "Task", input: { subagent_type: "general-purpose" } })).toBe(false);
    expect(allowed(coder, { tool: "Agent", input: {} })).toBe(false);
    expect(allowed(coder, { tool: "Read", input: {}, subagent: "explorer" })).toBe(true);
    expect(allowed(coder, { ...bash("ls"), subagent: "explorer" })).toBe(false);
    expect(allowed(coder, { tool: "Read", input: {}, subagent: "" })).toBe(false);
  });
});

test("matchesPattern", () => {
  expect(matchesPattern("npm run *", "npm run")).toBe(true);
  expect(matchesPattern("npm run:*", "npm run x")).toBe(true);
  expect(matchesPattern("npm run *", "npm runx")).toBe(false);
  expect(matchesPattern("a*b", "axxb")).toBe(true);
  expect(matchesPattern("a.b", "axb")).toBe(false);
});
