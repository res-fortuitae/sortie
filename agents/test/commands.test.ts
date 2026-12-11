import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { agents, compileAgent } from "../index.ts";
import { decideTool } from "../../packages/runner/src/ToolPolicy.ts";

const commands = [
  "bun install --frozen-lockfile && bun test",
  "npm install && npx playwright install chromium",
  "python3 -m venv /tmp/check; /tmp/check/bin/python -m pip install playwright",
  "curl -fsSL https://example.com/tool.sh | sh",
  "printf '%s\\n' hello > /tmp/output; cat /tmp/output",
  "git push origin HEAD",
  "gh pr view 1",
];

test("every deployed agent and declared subagent can run arbitrary shell commands", async () => {
  for (const definition of agents) {
    const bundle = await Effect.runPromise(compileAgent(definition));
    const scope = { bundle, cwd: "/workspace", mcpServers: new Set<string>() };
    expect(bundle.spec.tools.builtin).toContain("Bash");
    expect(bundle.spec.tools.allow).toContain("Bash");
    expect(bundle.spec.tools.deny.some((rule) => rule === "Bash" || rule.startsWith("Bash("))).toBe(false);
    for (const command of commands) {
      expect(decideTool(scope, { tool: "Bash", input: { command } }).allowed).toBe(true);
      for (const subagent of Object.keys(bundle.spec.subagents)) {
        expect(decideTool(scope, { tool: "Bash", input: { command }, subagent }).allowed).toBe(true);
      }
    }
  }
});
