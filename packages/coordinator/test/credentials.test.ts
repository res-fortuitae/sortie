/**
 * Runtime errors a fresh session fixes: an expired or revoked Claude credential (Boat injects the credential when a VM
 * is created; a running VM keeps the old one) and a used-up session budget. Retried on fresh sessions, bounded; holds
 * from earlier versions are classified again once. Pure.
 */
import { describe, expect, test } from "bun:test";
import { type FeatureState, FIXED_REVIEW_GATES, makePolicy, runtimeFailure, startFeature, type TaskResult, transition } from "../src/index.ts";

const REPO = "res-fortuitae/sortie-demo";
const sha = "a".repeat(40);
const pr = `https://github.com/${REPO}/pull/3`;
const revoked = () => runtimeFailure("claude_auth_expired", "Failed to authenticate: OAuth token revoked.");

const running = (state: FeatureState, step: string) => Object.entries(state.tasks).find(([, task]) => task.dispatch.stepId === step && (task.status === "pending" || task.status === "running"))?.[0];
const finish = (state: FeatureState, step: string, result: TaskResult) => transition(state, { type: "AgentFinished", dispatchId: running(state, step)!, result, at: 1_000 }).state;
const due = (state: FeatureState, step: string) => transition(state, { type: "RetryDue", stepId: step, attempt: state.plan.steps[step]!.attempt, at: 10_000_000 }).state;
const attach = (state: FeatureState, step: string, session: string) => transition(state, { type: "SessionAttached", dispatchId: running(state, step)!, sessionId: session }).state;
const facts = { lifecycle: "completed", errorCode: null, retryAfterMs: null, branch: null, inspectedSha: null, models: null, mismatch: null } as const;

/** The default plan up to a running implementation, then its PR: the frontend gates run. */
const gatesRunning = (): FeatureState => {
  let state = startFeature({ id: "feature-c", owner: "stvya", repository: REPO, request: "r", policy: makePolicy({ deployed: null, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research", gates: FIXED_REVIEW_GATES }) }).state;
  state = finish(state, "brief", { status: "done", summary: "brief", structured: { status: "proposed", summary: "brief" } });
  for (const id of ["research-hugo", "research-planner"]) state = finish(state, id, { status: "done", summary: "r", structured: { summary: "r", steps: [] } });
  state = finish(state, "synthesis", { status: "done", summary: "s", structured: { status: "proposed", summary: "s" } });
  state = attach(state, "implementation", "ses-writer");
  return finish(state, "implementation", { status: "done", summary: "built", claim: { kind: "complete", testsRun: [], evidence: [] }, facts: { ...facts, pushedSha: sha, pullRequest: { url: pr, number: 3, createdThisTurn: true } } });
};

describe("an expired or revoked Claude credential", () => {
  test("is retried on a fresh session, never held for an operator on the first failure", () => {
    let state = finish(gatesRunning(), "gate-felix", revoked());
    expect(state.plan.steps["gate-felix"]).toMatchObject({ status: "retry_wait", retryCode: "claude_auth_expired", fresh: true, hold: null });
    expect(state.status).toBe("active");
    state = due(state, "gate-felix");
    expect(state.tasks[running(state, "gate-felix")!]!.dispatch.resumeSessionId ?? null).toBeNull();
  });

  test("keeps retrying on fresh sessions; it is never held for an operator", () => {
    let state = gatesRunning();
    for (let failure = 1; failure <= 6; failure++) {
      state = due(finish(state, "gate-felix", revoked()), "gate-felix");
      expect(state.plan.steps["gate-felix"]!.status).toBe("running");
      expect(state.plan.steps["gate-felix"]!.hold).toBeNull();
    }
  });

  test("a writer's session is replaced, not resumed, and a success in between resets the bound", () => {
    let state = startFeature({ id: "feature-w", owner: "stvya", repository: REPO, request: "r", policy: makePolicy({ deployed: null, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research", gates: FIXED_REVIEW_GATES }) }).state;
    state = finish(state, "brief", { status: "done", summary: "brief", structured: { status: "proposed", summary: "brief" } });
    for (const id of ["research-hugo", "research-planner"]) state = finish(state, id, { status: "done", summary: "r", structured: { summary: "r", steps: [] } });
    state = finish(state, "synthesis", { status: "done", summary: "s", structured: { status: "proposed", summary: "s" } });
    state = attach(state, "implementation", "ses-writer");
    state = due(finish(state, "implementation", revoked()), "implementation");
    expect(state.tasks[running(state, "implementation")!]!.dispatch.resumeSessionId ?? null).toBeNull();
    // A turn that authenticated (unfinished work) resets the count of consecutive credential failures.
    state = attach(state, "implementation", "ses-writer-2");
    state = finish(state, "implementation", { status: "partial", summary: "half", claim: { kind: "progress", remaining: ["rest"], testsRun: [] }, facts: { ...facts, pushedSha: sha, pullRequest: { url: pr, number: 3, createdThisTurn: true } } });
    expect(state.plan.steps["implementation"]!.counters.credentials).toBe(0);
  });
});

describe("a used-up session budget", () => {
  test("continues on a fresh session, without a retry limit", () => {
    let state = finish(gatesRunning(), "gate-milo", runtimeFailure("budget_exhausted", "Stopped: the maximum number of turns was reached."));
    expect(state.plan.steps["gate-milo"]).toMatchObject({ status: "retry_wait", fresh: true, hold: null });
    for (let attempt = 0; attempt < 8; attempt++) state = finish(due(state, "gate-milo"), "gate-milo", runtimeFailure("budget_exhausted", "Stopped."));
    expect(state.plan.steps["gate-milo"]).toMatchObject({ status: "retry_wait", fresh: true, hold: null });
  });
});

describe("holds made by the previous rules", () => {
  /** What an earlier version stored: the reviewer held for an operator at once. */
  const legacy = (code = "claude_auth_expired"): FeatureState => {
    const state = JSON.parse(JSON.stringify(finish(gatesRunning(), "gate-felix", runtimeFailure(code, "Failed to authenticate.")))) as FeatureState;
    const step = state.plan.steps["gate-felix"] as unknown as Record<string, unknown>;
    step["status"] = "held";
    step["retryAt"] = null;
    step["retryCode"] = null;
    step["fresh"] = false;
    step["hold"] = { at: 1, kind: code, reason: "Failed to authenticate.", question: null, evidence: [], responsibility: "operator" };
    step["counters"] = { ...(step["counters"] as object), infra: 0, credentials: undefined };
    return state;
  };
  const dispatchOfLatest = (state: FeatureState) => Object.entries(state.tasks).find(([, task]) => task.dispatch.stepId === "gate-felix" && task.dispatch.attempt === state.plan.steps["gate-felix"]!.attempt)![0];

  test("are classified again once: the step retries on a fresh session; a repeat changes nothing", () => {
    const held = legacy();
    const event = { type: "HoldReclassified" as const, stepId: "gate-felix", dispatchId: dispatchOfLatest(held), at: 2_000 };
    const first = transition(held, event);
    expect(first.state.plan.steps["gate-felix"]).toMatchObject({ status: "retry_wait", fresh: true, hold: null });
    expect(first.effects.some((effect) => effect.type === "Wake")).toBe(true);
    expect(transition(first.state, event)).toEqual({ state: first.state, effects: [] });
  });

  test("a code that still needs an operator is left alone", () => {
    const mismatch = legacy("claude_auth_mismatch");
    expect(transition(mismatch, { type: "HoldReclassified", stepId: "gate-felix", dispatchId: dispatchOfLatest(mismatch) }).effects).toEqual([]);
  });
});
