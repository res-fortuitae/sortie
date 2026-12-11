/**
 * A write step's own publication identity and its reconciliation: pure, against `classify` and `transition`.
 * The Board-level acceptance (SessionView → runtime facts → coordinator) is apps/board/test/publication.test.ts.
 */
import { describe, expect, test } from "bun:test";
import {
  classify, type FeatureState, FIXED_REVIEW_GATES, makePolicy, normalizeHandoff, type PublicationCheck, publishedIdentity, type RuntimeFacts, startFeature,
  type StepContext, type TaskResult, transition,
} from "../src/index.ts";

const REPO = "res-fortuitae/sortie-demo";
const sha = "a".repeat(40);
const newer = "c".repeat(40);
const pr = `https://github.com/${REPO}/pull/9`;
const branch = "agent/feature-1";
const complete = { kind: "complete", testsRun: [], evidence: [] } as const;
const noPush = (extra: Partial<RuntimeFacts> = {}): RuntimeFacts => ({
  lifecycle: "completed", errorCode: null, retryAfterMs: null, pushedSha: null, branch, pullRequest: null,
  inspectedSha: null, models: null, mismatch: null, ...extra,
});
const open = (extra: Partial<PublicationCheck> = {}): PublicationCheck => ({ sha, pullRequestUrl: pr, state: "open", headSha: sha, headRef: branch, sameRepository: true, ...extra });
const write: StepContext = { kind: "write", pinnedSha: null, coverage: [], previousSha: sha, pullRequestUrl: pr, publishedBranch: branch };

describe("classify: a no-change completion of published work", () => {
  test("is accepted only when the checkout and GitHub agree with the recorded artifact", () => {
    expect(classify(write, noPush({ checkedOutSha: sha, publication: open() }), complete)).toEqual({ kind: "ready_for_review", sha, pullRequestUrl: pr });
  });
  test("a step that never published is asked to publish (no artificial borrowing)", () => {
    expect(classify({ ...write, previousSha: null }, noPush({ checkedOutSha: sha, publication: open() }), complete)).toMatchObject({ kind: "work_progress", sha: null });
  });
  test("a checkout ahead of the published head is unpublished work", () => {
    const outcome = classify(write, noPush({ checkedOutSha: newer, publication: open() }), complete);
    expect(outcome.kind).toBe("work_progress");
    expect(JSON.stringify(outcome)).toContain(`checkout is at ${newer}`);
  });
  test("closed, merged, missing and fork pull requests fail with their own reasons", () => {
    expect(classify(write, noPush({ publication: open({ state: "closed" }) }), complete)).toMatchObject({ kind: "policy_restriction", code: "pull_request_closed", responsibility: "owner" });
    expect(classify(write, noPush({ publication: open({ state: "merged" }) }), complete)).toMatchObject({ kind: "policy_restriction", code: "pull_request_merged" });
    expect(classify(write, noPush({ publication: open({ state: "missing" }) }), complete)).toMatchObject({ kind: "policy_restriction", code: "pull_request_missing" });
    expect(classify(write, noPush({ publication: open({ sameRepository: false }) }), complete)).toMatchObject({ kind: "policy_restriction", code: "pull_request_fork" });
  });
  test("a branch mismatch or a check of another artifact is an operator failure; an unverifiable check is retried", () => {
    expect(classify(write, noPush({ publication: open({ headRef: "other" }) }), complete)).toMatchObject({ kind: "unrecoverable_system_failure", code: "publication_mismatch" });
    expect(classify(write, noPush({ publication: open({ sha: newer }) }), complete)).toMatchObject({ kind: "unrecoverable_system_failure", code: "publication_mismatch" });
    expect(classify(write, noPush({ publication: open({ state: "unverified", detail: "forbidden" }) }), complete)).toMatchObject({ kind: "retriable_infrastructure", code: "publication_unverified" });
  });
  test("a newer head on GitHub is continued from, never accepted as this step's", () => {
    expect(classify(write, noPush({ publication: open({ headSha: newer }) }), complete)).toEqual({ kind: "retriable_infrastructure", code: "work_target_moved", retryAfterMs: 0, observedHead: newer });
  });
  test("a turn that pushed is judged by its push, not reconciled", () => {
    expect(classify(write, noPush({ pushedSha: newer, publication: open({ state: "closed" }) }), complete)).toEqual({ kind: "ready_for_review", sha: newer, pullRequestUrl: pr });
  });
});

describe("handoff normalization", () => {
  test("a writer's checkout is a runtime fact even when nothing was pushed; no push is claimed", () => {
    const dispatch = { id: "d", agent: "coder", stage: "implementation", featureId: "f", generation: 1, repository: REPO, request: "r", specRevision: "1", candidate: null, context: [], kind: "write" } as const;
    const result = normalizeHandoff(dispatch, { outcome: "completed", summary: "", headSha: null, pushed: false, branch, pullRequest: null, structured: { status: "done", summary: "unchanged", testsRun: [], followUps: [] }, inspected: { startHead: sha, head: sha } });
    expect(result.facts).toMatchObject({ pushedSha: null, pullRequest: null, checkedOutSha: sha });
    expect(result.headSha).toBeUndefined();
  });
});

/** A plan with one write; the write's first turn pushed and reported an environment problem; a replacement ran. */
const plan = { basedOn: 1, steps: [
  { id: "harness", kind: "write", agent: "coder", scope: "harness", dependsOn: [] },
  { id: "concept", kind: "review", agent: "felix", scope: "concept", dependsOn: ["harness"] },
  { id: "feasibility", kind: "read", agent: "planner", scope: "feasibility", dependsOn: ["concept"] },
] };
const running = (state: FeatureState, step: string) => Object.entries(state.tasks).find(([, task]) => task.dispatch.stepId === step && task.status !== "completed" && task.status !== "stopped")![0];
const finish = (state: FeatureState, step: string, result: TaskResult) => transition(state, { type: "AgentFinished", dispatchId: running(state, step), result }).state;
const replacement = (): FeatureState => {
  let state = startFeature({ id: "feature-1", owner: "stvya", repository: REPO, request: "r", policy: makePolicy({ deployed: null, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research", gates: FIXED_REVIEW_GATES }) }).state;
  state = finish(state, "brief", { status: "done", summary: "plan", structured: { status: "proposed", summary: "plan", plan } });
  state = finish(state, "harness", {
    status: "blocked", summary: "offline", claim: { kind: "environment_problem", problem: { kind: "service_unavailable", tool: "network", detail: "offline" } },
    facts: noPush({ pushedSha: sha, pullRequest: { url: pr, number: 9, createdThisTurn: true } }),
  });
  return state;
};

describe("a step's own publication", () => {
  test("is recorded from runtime facts whatever the outcome, with provenance", () => {
    const state = replacement();
    expect(state.plan.steps["harness"]!.published).toMatchObject({ sha, pullRequestUrl: pr, branch });
    expect(state.plan.steps["harness"]!.sha).toBeNull();
    expect(publishedIdentity(state, "harness")).toMatchObject({ sha, pullRequestUrl: pr, branch });
  });
  test("rows from before the record derive it from the step's own results only", () => {
    const state = replacement();
    const legacy = JSON.parse(JSON.stringify(state)) as FeatureState;
    delete (legacy.plan.steps["harness"] as { published?: unknown }).published;
    expect(publishedIdentity(legacy, "harness")).toMatchObject({ sha, pullRequestUrl: pr });
    expect(publishedIdentity(legacy, "concept")).toBeNull();
  });
  test("the trusted reconcile event releases only the false hold, once; the plan's follow-up and the lead's checkpoint come before any final gate", () => {
    let state = finish(replacement(), "harness", { status: "done", summary: "unchanged", claim: complete, facts: noPush({ checkedOutSha: sha, publication: open({ state: "unverified" }) }) });
    expect(state.plan.steps["harness"]).toMatchObject({ status: "retry_wait", retryCode: "publication_unverified", hold: null });
    // The stored shape of the incident: the previous version's false "no progress" hold, without the new records.
    const legacy = JSON.parse(JSON.stringify(state)) as FeatureState;
    const held = legacy.plan.steps["harness"]! as unknown as Record<string, unknown>;
    delete held["published"];
    held["status"] = "held";
    held["retryAt"] = null;
    held["retryCode"] = null;
    held["hold"] = { at: 1, kind: "no_progress", reason: "no progress", evidence: [], question: null, responsibility: "operator" };
    held["lastOutcome"] = "work_progress";
    for (const task of Object.values(legacy.tasks)) if (task.result?.facts) delete (task.result.facts as { publication?: unknown }).publication;
    const dispatchId = Object.entries(legacy.tasks).find(([, task]) => task.dispatch.stepId === "harness" && task.dispatch.attempt === legacy.plan.steps["harness"]!.attempt)![0];
    const event = (publication: PublicationCheck, checkedOutSha = sha) => ({ type: "PublicationReconciled" as const, stepId: "harness", dispatchId, checkedOutSha, publication });

    // Unpublished (checkout elsewhere) or another step's dispatch: the hold stands, nothing changes.
    expect(transition(legacy, event(open(), newer)).effects).toEqual([]);
    expect(transition(legacy, { ...event(open()), dispatchId: "other" }).effects).toEqual([]);
    // A closed PR replaces the false hold with the true reason.
    expect(transition(legacy, event(open({ state: "closed" }))).state.plan.steps["harness"]!.hold).toMatchObject({ kind: "pull_request_closed", responsibility: "owner" });

    const recovered = transition(legacy, event(open()));
    state = recovered.state;
    expect(state.plan.steps["harness"]).toMatchObject({ status: "parked", sha, complete: true, hold: null });
    expect(state.candidate).toEqual({ headSha: sha, pullRequestUrl: pr });
    expect(recovered.effects.filter((effect) => effect.type === "Dispatch").map((effect) => effect.type === "Dispatch" ? effect.dispatch.stepId : null)).toEqual(["concept"]);
    // Idempotent: a second delivery (restart, repeated reconcile) changes nothing.
    expect(transition(state, event(open()))).toEqual({ state, effects: [] });

    // The concept is approved at the head; the lead's follow-up read runs; the final gates still wait.
    const attest = { ...noPush({ branch: null, inspectedSha: sha, inspectedStartSha: sha }) };
    state = finish(state, "concept", { status: "approve", summary: "concept", headSha: sha, evidence: ["concept doc"], facts: attest });
    expect(state.plan.steps["feasibility"]!.status).toBe("running");
    expect(state.plan.steps["gate-felix"]!.status).toBe("waiting");
    state = finish(state, "feasibility", { status: "done", summary: "feasible", structured: { summary: "feasible", steps: [] } });
    // The lead decides what follows the plan; only it can put the owner's checkpoint.
    const lead = Object.keys(state.plan.steps).find((id) => id.startsWith("continue-"))!;
    expect(state.plan.steps[lead]).toMatchObject({ status: "running", spec: { kind: "plan", agent: "alex", dependsOn: ["feasibility"] } });
    expect(state.plan.steps["gate-felix"]!.status).toBe("waiting");
    state = finish(state, lead, { status: "blocked", summary: "checkpoint", structured: { status: "needs_input", summary: "Round 1 ready", openQuestions: [], blockers: [{ question: "Approve the direction?", decision: "Design direction", options: ["approve", "revise"] }] } });
    expect(state.status).toBe("blocked");
    expect(state.plan.steps[lead]!.hold).toMatchObject({ responsibility: "owner", kind: "human_question" });
    expect(Object.values(state.plan.steps).filter((step) => step.spec.mandatory).every((step) => step.status === "waiting")).toBe(true);
  });

  test("the default plan is unaffected: gates run as soon as the implementation is complete, with no lead continuation", () => {
    let state = startFeature({ id: "feature-2", owner: "stvya", repository: REPO, request: "r", policy: makePolicy({ deployed: null, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research", gates: FIXED_REVIEW_GATES }) }).state;
    state = finish(state, "brief", { status: "done", summary: "brief", structured: { status: "proposed", summary: "brief" } });
    for (const id of ["research-hugo", "research-planner"]) state = finish(state, id, { status: "done", summary: "r", structured: { summary: "r", steps: [] } });
    state = finish(state, "synthesis", { status: "done", summary: "s", structured: { status: "proposed", summary: "s" } });
    state = finish(state, "implementation", { status: "done", summary: "built", claim: complete, facts: noPush({ pushedSha: sha, pullRequest: { url: pr, number: 9, createdThisTurn: true } }) });
    expect(state.plan.steps["gate-felix"]!.status).toBe("running");
    expect(state.plan.steps["gate-milo"]!.status).toBe("running");
    expect(Object.keys(state.plan.steps).some((id) => id.startsWith("continue-"))).toBe(false);
  });
});
