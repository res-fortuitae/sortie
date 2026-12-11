import { outcomeOfResult } from "@sortie/core";
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import alex from "../alex/agent.ts";
import { compileAgent, LeadDecision } from "../index.ts";

const proposal: LeadDecision = {
  status: "needs_input",
  summary: "The repository has not been selected.",
  repository: null,
  specRevision: "feature-1:1",
  acceptanceCriteria: [],
  evidence: [],
  tasks: [],
  blockers: [{ question: "Which repository should this feature target?", reason: "Required before codebase discovery." }],
  candidate: null,
  reviewEvidence: [],
};

test("Alex blocks through the existing session outcome contract", () => {
  const decoded = Schema.decodeUnknownSync(LeadDecision)(proposal);
  expect(outcomeOfResult(decoded)).toBe("needs_input");
});

test("an answered lead decision is a valid terminal result for a read-only question", () => {
  const answered = { ...proposal, status: "answered", summary: "Retries back off exponentially." };
  expect(Schema.is(LeadDecision)(answered)).toBe(true);
  expect(Schema.is(LeadDecision)({ ...answered, summary: "" })).toBe(false);
});

test("Alex has unrestricted shell access and retains its publishing and MCP role", async () => {
  const { spec } = await Effect.runPromise(compileAgent(alex));
  expect(spec.tools.builtin).toEqual(["Read", "Glob", "Grep", "Bash"]);
  expect(spec.tools.allow).toContain("Bash");
  expect(spec.tools.deny).toEqual([]);
  expect(spec.git).toEqual({ push: false, openPullRequest: false });
  expect(spec.handoffs).toEqual([]);
  const grants = Object.fromEntries(Object.entries(spec.mcp));
  expect(grants.board?.allow).toEqual(["task_get", "task_note"]);
  expect(grants.github?.allow).not.toContain("create_issue");
  expect(grants.linear?.allow).not.toContain("save_comment");
});

test("lead proposals reject unregistered roles and mutable commit identifiers", () => {
  const accepts = Schema.is(LeadDecision);
  expect(accepts({ ...proposal, tasks: [{ id: "recurse", agent: "alex", objective: "Spawn another lead", dependsOn: [], acceptanceCriteria: ["Done"] }] })).toBe(false);
  expect(accepts({ ...proposal, candidate: { pullRequestUrl: "https://github.com/res-fortuitae/sortie-demo/pull/1", headSha: "main" } })).toBe(false);
  expect(accepts({ ...proposal, status: "merged" })).toBe(false);
});
