import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { agents, compileAgent, WorkflowAttestation } from "../index.ts";

test("workflow review attestations require an immutable candidate and concrete evidence", () => {
  const accepts = Schema.is(WorkflowAttestation);
  const valid = { verdict: "approve", headSha: "a".repeat(40), summary: "Verified keyboard navigation", evidence: ["Tab and Enter complete the feedback scenario on preview, candidate abc."] };
  expect(accepts(valid)).toBe(true);
  expect(accepts({ ...valid, verdict: "done" })).toBe(false);
  expect(accepts({ ...valid, headSha: "main" })).toBe(false);
  expect(accepts({ ...valid, evidence: [] })).toBe(false);
  expect(accepts({ ...valid, evidence: [""] })).toBe(false);
});

test("verification roles have unrestricted commands and retain nonpublishing workflow roles", async () => {
  for (const persona of ["felix", "milo", "iris", "nora", "hugo"]) {
    const agent = agents.find((definition) => definition.input.name === `${persona}-review`)!;
    expect(agent).toBeDefined();
    const { spec } = await Effect.runPromise(compileAgent(agent));
    expect(spec.git).toEqual({ push: false, openPullRequest: false });
    expect(spec.handoffs).toEqual([]);
    expect(spec.tools.builtin).not.toContain("Write");
    expect(spec.tools.builtin).not.toContain("Edit");
    expect(spec.tools.builtin).not.toContain("Agent");
    expect(spec.tools.allow).toContain("Bash");
    expect(spec.tools.deny).toEqual([]);
    const grants = Object.fromEntries(Object.entries(spec.mcp));
    expect(grants.board?.allow).toEqual(["task_get", "task_note"]);
    expect(grants.github?.allow).not.toContain("create_issue");
    expect(grants.linear?.allow).not.toContain("save_comment");
  }
});
