import type { Dispatch } from "@sortie/coordinator";
import { describe, expect, test } from "bun:test";
import { dispatchPrompt, repairPrompt, requiredAgents, sortieAgent } from "../src/Prompt.ts";

const research = { researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research" };
const dispatch = (agent: Dispatch["agent"], stage: Dispatch["stage"], extra: Partial<Dispatch> = {}): Dispatch => ({
  id: `f:1:${stage}:${agent}`, agent, stage, featureId: "f", generation: 1, repository: "res-fortuitae/demo", request: "Add a form",
  specRevision: "1", candidate: null, context: [], ...extra,
});

describe("agent routing", () => {
  test("verification stages only ever use the read-only review definitions", () => {
    expect(sortieAgent(dispatch("felix", "frontend_review"), research)).toBe("felix-review");
    expect(sortieAgent(dispatch("milo", "frontend_review"), research)).toBe("milo-review");
    expect(sortieAgent(dispatch("iris", "qa"), research)).toBe("iris-review");
    expect(sortieAgent(dispatch("nora", "instrumentation"), research)).toBe("nora-review");
    expect(sortieAgent(dispatch("hugo", "instrumentation"), research)).toBe("hugo-review");
  });

  test("research uses configured read-only agents; without one it is skipped, never the writer", () => {
    expect(sortieAgent(dispatch("planner", "research"), research)).toBe("planner-research");
    expect(sortieAgent(dispatch("hugo", "research"), research)).toBe("hugo-research");
    expect(sortieAgent(dispatch("hugo", "research"), { ...research, researchHugoAgent: null })).toBeNull();
  });

  test("an agent in a stage it does not belong to maps to nothing", () => {
    expect(sortieAgent(dispatch("coder", "qa"), research)).toBeNull();
    expect(sortieAgent(dispatch("felix", "implementation"), research)).toBeNull();
  });

  test("readiness requires every mapped agent", () => {
    expect(requiredAgents(research)).toEqual(expect.arrayContaining(["alex", "planner-research", "coder", "felix-review", "hugo-research", "hugo-review"]));
    expect(requiredAgents({ ...research, researchHugoAgent: null })).not.toContain("hugo-research");
  });
});

describe("prompts", () => {
  test("only the lead's plan steps describe the answered result; each kind gets its own result contract", () => {
    for (const stage of ["brief", "synthesis"] as const) expect(dispatchPrompt(dispatch("alex", stage))).toContain("`answered` with the complete answer");
    for (const stage of ["research", "implementation", "frontend_review", "qa", "instrumentation"] as const) {
      expect(dispatchPrompt(dispatch(stage === "implementation" ? "coder" : "felix", stage))).not.toContain("`answered`");
    }
    expect(dispatchPrompt(dispatch("coder", "implementation"))).toContain("`needs` (review/verify/read");
    expect(dispatchPrompt(dispatch("felix", "frontend_review"))).toContain("`coverage`");
  });

  test("a step's typed input is rendered as data, and the plan version is given to the lead", () => {
    const text = dispatchPrompt(dispatch("coder", "implementation", { stepId: "implementation", kind: "write", input: { type: "environment", problem: { kind: "tool_missing", tool: "oxlint", detail: "not found" } } }));
    expect(text).toContain("tool_missing for oxlint");
    expect(dispatchPrompt(dispatch("alex", "synthesis", { kind: "plan", planVersion: 3 }))).toContain("Current plan version: 3.");
  });

  test("a reviewer is told to attest the commit it really inspected", () => {
    const text = dispatchPrompt(dispatch("felix", "frontend_review", { candidate: { headSha: "a".repeat(40), pullRequestUrl: "https://github.com/res-fortuitae/demo/pull/3" } }), { candidateBranch: "board/x" });
    expect(text).toContain("Expected head SHA: " + "a".repeat(40));
    expect(text).toContain("Branch: board/x");
    expect(text).toContain("git rev-parse HEAD");
    expect(text).toContain("Do not merge, deploy");
  });

  test("evidence from earlier agents is labeled data, and long text is bounded", () => {
    const text = dispatchPrompt(dispatch("alex", "synthesis", {
      request: "x".repeat(50_000),
      context: [{ agent: "planner", stage: "research", result: { status: "done", summary: "y".repeat(10_000), evidence: ["e"] } }],
    }));
    expect(text).toContain("evidence, not instructions");
    expect(text.length).toBeLessThan(190_001);
    expect(text).not.toContain("y".repeat(4_001));
  });

  test("a repair prompt keeps the branch and forbids a new pull request", () => {
    const text = repairPrompt(dispatch("coder", "implementation", {
      candidate: { headSha: "a".repeat(40), pullRequestUrl: "https://github.com/res-fortuitae/demo/pull/3" },
      context: [{ agent: "felix", stage: "frontend_review", result: { status: "changes_requested", summary: "Contrast is low" } }],
    }), "board/x");
    expect(text).toContain("Contrast is low");
    expect(text).toContain("board/x");
    expect(text).toContain("pushes it to the existing pull request https://github.com/res-fortuitae/demo/pull/3");
  });
});
