import { describe, expect, test } from "bun:test";
import {
  type Dispatch, type FeatureState, FIXED_REVIEW_GATES, holds, makePolicy, normalizeHandoff, ownerHold, pendingDispatches, planSteps,
  renderStatus, runtimeFailure, selectedRepository, startFeature, statusOf, type TaskResult, transition, upgradeFeature,
  validatePlan,
} from "../src/index.ts";

const REPO = "res-fortuitae/sortie-demo";
const sha = "a".repeat(40);
const nextSha = "b".repeat(40);
const pr = `https://github.com/${REPO}/pull/1`;
const done: TaskResult = { status: "done", summary: "Finished." };
/** What the runner read from git for a read-only session: the checkout at start and at the end of the turn. */
const attested = (at: string, start = at): NonNullable<TaskResult["facts"]> => ({
  lifecycle: "completed", errorCode: null, retryAfterMs: null, pushedSha: null, branch: null, pullRequest: null,
  inspectedSha: at, inspectedStartSha: start, models: null, mismatch: null,
});
const approve = (at = sha): TaskResult => ({ status: "approve", summary: "Verified.", headSha: at, evidence: ["Executed the acceptance scenario."], facts: attested(at) });
const changes = (at = sha, finding = "Fix keyboard navigation"): TaskResult => ({ status: "changes_requested", summary: finding, headSha: at, evidence: [], facts: attested(at) });
const built = (at = sha): TaskResult => ({ ...done, headSha: at, pullRequestUrl: pr });
const gated = makePolicy({ deployed: null, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research", gates: FIXED_REVIEW_GATES });
const create = () => startFeature({ id: "feature-1", owner: "stvya", repository: REPO, request: "Build feedback form", policy: gated });

const running = (state: FeatureState) => state.active.filter((id) => state.tasks[id]!.status !== "completed");
const stepOf = (state: FeatureState, id: string) => state.plan.steps[id]!;
const dispatchOf = (state: FeatureState, step: string): Dispatch => {
  const id = stepOf(state, step).dispatchId;
  if (id === null) throw new Error(`${step} has no dispatch (${stepOf(state, step).status})`);
  return state.tasks[id]!.dispatch;
};
const finishStep = (state: FeatureState, step: string, result: TaskResult, at = 0) =>
  transition(state, { type: "AgentFinished", dispatchId: dispatchOf(state, step).id, result, at });
const finish = (state: FeatureState, result: TaskResult = done, id = running(state)[0]!) =>
  transition(state, { type: "AgentFinished", dispatchId: id, result });
const attach = (state: FeatureState, step: string, session: string) =>
  transition(state, { type: "SessionAttached", dispatchId: dispatchOf(state, step).id, sessionId: session }).state;
const dispatched = (effects: readonly { type: string }[]) => effects.filter((effect): effect is { type: "Dispatch"; dispatch: Dispatch } => effect.type === "Dispatch").map((effect) => effect.dispatch);

/** brief → research → synthesis → implementation running. */
const implementation = () => {
  let state = finish(create().state).state;
  for (const id of running(state)) state = finish(state, done, id).state;
  return finish(state).state;
};
/** The implementation published `sha`: the frontend gates are running. */
const review = () => finishStep(attach(implementation(), "implementation", "ses-coder"), "implementation", built()).state;
const approveAll = (state: FeatureState, at = sha) => {
  for (let guard = 0; guard < 20 && state.status === "active"; guard++) {
    const open = running(state).filter((id) => state.tasks[id]!.dispatch.kind === "review" || state.tasks[id]!.dispatch.kind === "verify");
    if (open.length === 0) break;
    state = finish(state, approve(at), open[0]!).state;
  }
  return state;
};
const v2 = (structured: unknown) => ({ ...done, structured } as TaskResult);

describe("the default plan", () => {
  test("only the full independently verified candidate reaches a reviewed PR, gates in order", () => {
    let state = review();
    expect(running(state).map((id) => state.tasks[id]!.dispatch.agent)).toEqual(["felix", "milo"]);
    expect(state.stage).toBe("frontend_review");
    state = finish(state, approve()).state;
    state = finish(state, approve(), running(state)[0]!).state;
    expect(running(state).map((id) => state.tasks[id]!.dispatch.agent)).toEqual(["iris"]);
    state = finish(state, approve()).state;
    expect(running(state).map((id) => state.tasks[id]!.dispatch.agent)).toEqual(["nora", "hugo"]);
    state = finish(state, approve()).state;
    const result = finish(state, approve());
    expect(result.state.status).toBe("reviewed_pr");
    expect(JSON.stringify(result.effects)).toContain("No merge or deployment performed");
    // The idle writer session is released once its candidate passed.
    expect(result.effects).toContainEqual(expect.objectContaining({ type: "Stop", sessionId: "ses-coder" }));
  });

  test("parallel results and redeliveries cannot dispatch a step twice", () => {
    const initial = finish(create().state).state;
    const [hugo, planner] = running(initial);
    const one = finish(initial, done, planner!);
    expect(dispatched(one.effects)).toEqual([]);
    expect(finish(one.state, done, planner!)).toEqual({ state: one.state, effects: [] });
    const two = finish(one.state, done, hugo!);
    expect(two.state.stage).toBe("synthesis");
    expect(dispatched(two.effects)).toHaveLength(1);
    expect(finish(two.state, done, hugo!).effects).toEqual([]);
  });

  test("restart serialization preserves deterministic pending dispatch identities", () => {
    const first = create();
    const restored: FeatureState = JSON.parse(JSON.stringify(first.state));
    expect(pendingDispatches(restored)).toEqual(pendingDispatches(first.state));
    const id = restored.active[0]!;
    const attached = transition(restored, { type: "SessionAttached", dispatchId: id, sessionId: "s1" });
    expect(pendingDispatches(attached.state)).toEqual([]);
    expect(transition(attached.state, { type: "SessionAttached", dispatchId: id, sessionId: "s2" }).effects)
      .toEqual([{ type: "Stop", dispatchId: id, sessionId: "s2" }]);
  });

  test("the lead's spec revision and structured context reach later dispatches", () => {
    const result = finish(create().state, v2({ status: "proposed", summary: "brief", specRevision: "brief-2", acceptanceCriteria: ["Keyboard usable"] }));
    const dispatch = pendingDispatches(result.state)[0]!;
    expect(dispatch.specRevision).toBe("brief-2");
    expect(dispatch.context[0]!.result.structured).toMatchObject({ specRevision: "brief-2" });
  });

  test("cancel fences completion and stops a dispatch whose response arrives late", () => {
    const state = implementation();
    const id = running(state)[0]!;
    const canceled = transition(state, { type: "Cancel", actor: "stvya", eventId: "cancel1" });
    expect(canceled.state.status).toBe("canceled");
    expect(pendingDispatches(canceled.state)).toEqual([]);
    expect(finish(canceled.state, built(), id).state).toBe(canceled.state);
    expect(transition(canceled.state, { type: "SessionAttached", dispatchId: id, sessionId: "late" }).effects)
      .toEqual([{ type: "Stop", dispatchId: id, sessionId: "late" }]);
  });
});

describe("review loop", () => {
  test("changes requested fence the other gate, the writer repairs on its own session, and both gates re-review the new SHA", () => {
    const state = review();
    const milo = dispatchOf(state, "gate-milo").id;
    const repaired = finishStep(state, "gate-felix", changes());
    expect(repaired.state.repairRounds).toBe(1);
    expect(repaired.effects).toContainEqual({ type: "Stop", dispatchId: milo, sessionId: null });
    const repair = dispatchOf(repaired.state, "implementation");
    expect(repair.input).toMatchObject({ type: "repair", sha, findings: [expect.stringContaining("Fix keyboard navigation")] });
    expect(repair.resumeSessionId).toBe("ses-coder");
    expect(repair.workTarget).toMatchObject({ writeBranch: "agent/feature-1", headSha: sha, pullRequestUrl: pr });
    expect(ownerHold(repaired.state)).toBeNull();
    const again = finishStep(repaired.state, "implementation", built(nextSha));
    expect(running(again.state).map((id) => again.state.tasks[id]!.dispatch.agent)).toEqual(["felix", "milo"]);
    expect(dispatchOf(again.state, "gate-felix").candidate?.headSha).toBe(nextSha);
    // The fenced old milo attempt cannot settle anything.
    expect(finish(again.state, approve(), milo).state).toBe(again.state);
  });

  test("an approval for another commit is invalid and re-run on a fresh session, never held", () => {
    let state = review();
    for (let round = 1; round <= 4; round++) {
      state = finishStep(state, "gate-felix", approve(nextSha)).state;
      expect(stepOf(state, "gate-felix").status).toBe("running");
      expect(stepOf(state, "gate-felix").hold).toBeNull();
      expect(dispatchOf(state, "gate-felix").input).toMatchObject({ type: "review_rerun" });
    }
    expect(state.status).toBe("active");
  });

  test("a verdict is accepted whatever it says it covered, and an approval needs no listed evidence", () => {
    const state = review();
    const approved = finishStep(state, "gate-felix", { ...approve(), evidence: [] });
    expect(stepOf(approved.state, "gate-felix").status).toBe("done");
  });

  test("repeated identical findings on an unchanged commit restart the writer on a fresh session, never a hold", () => {
    let state = attach(review(), "implementation", "ses-coder");
    state = finishStep(state, "gate-felix", changes()).state;
    state = finishStep(state, "implementation", built(sha)).state; // no new commit
    state = finishStep(state, "gate-felix", changes()).state;
    const writer = stepOf(state, "implementation");
    expect(writer.hold).toBeNull();
    expect(writer.status).toBe("running");
    expect(dispatchOf(state, "implementation").resumeSessionId).toBeNull();
    expect(dispatchOf(state, "implementation").input).toMatchObject({ type: "repair" });
    expect(state.status).toBe("active");
  });

  test("there is no repair limit: every requested change goes back to the writer", () => {
    let state = { ...review(), maxRepairRounds: 0 };
    for (let round = 1; round <= 6; round++) {
      state = finishStep(state, "gate-felix", changes(sha, `finding ${round}`)).state;
      expect(stepOf(state, "implementation").hold).toBeNull();
      expect(dispatchOf(state, "implementation").input).toMatchObject({ type: "repair" });
      state = finishStep(state, "implementation", built(sha)).state;
    }
    expect(state.status).toBe("active");
  });

  test("an observed PR change invalidates approvals, also after the feature finished", () => {
    let state = finishStep(review(), "gate-felix", approve()).state;
    const changed = transition(state, { type: "CandidateChanged", candidate: { headSha: nextSha, pullRequestUrl: pr } });
    expect(stepOf(changed.state, "gate-felix").approvedSha).toBeNull();
    expect(dispatchOf(changed.state, "gate-felix").candidate?.headSha).toBe(nextSha);
    state = approveAll(review());
    expect(state.status).toBe("reviewed_pr");
    const reopened = transition(state, { type: "CandidateChanged", candidate: { headSha: nextSha, pullRequestUrl: pr } });
    expect(reopened.state.status).toBe("active");
    expect(running(reopened.state).map((id) => reopened.state.tasks[id]!.dispatch.agent)).toEqual(["felix", "milo"]);
  });
});

describe("agent requests (A1)", () => {
  const needs = (remaining: string[] = []) => v2({ status: "partial", summary: "Ready for frontend and accessibility review", testsRun: ["bun test"], remaining, needs: [{ capability: "review", agents: ["felix", "milo"], scope: "the new form", why: "UI change" }] });
  const published = (result: TaskResult): TaskResult => ({ ...result, headSha: sha, pullRequestUrl: pr });

  test("a writer that asks for reviewers gets them at its pushed SHA with no owner involvement and is resumed with their results", () => {
    const state = attach(implementation(), "implementation", "ses-coder");
    const asked = finishStep(state, "implementation", published(needs(["Wire the analytics event"])));
    expect(ownerHold(asked.state)).toBeNull();
    expect(asked.state.status).toBe("active");
    const reviewers = dispatched(asked.effects);
    expect(reviewers.map((item) => item.agent).sort()).toEqual(["felix", "milo"]);
    expect(reviewers.every((item) => item.candidate?.headSha === sha && item.definition?.endsWith("-review"))).toBe(true);
    expect(stepOf(asked.state, "implementation").status).toBe("parked");
    // Interim review: mandatory gates wait for the complete candidate.
    expect(stepOf(asked.state, "gate-felix").status).toBe("waiting");
    let next = finish(asked.state, approve(), running(asked.state)[0]!).state;
    next = finish(next, { ...changes(sha, "Label the email field") }, running(next)[0]!).state;
    const resumed = dispatchOf(next, "implementation");
    expect(resumed.resumeSessionId).toBe("ses-coder");
    expect(resumed.input?.type).toBe("repair");
    expect(JSON.stringify(resumed.input)).toContain("Label the email field");
  });

  test("a complete candidate with requested reviewers runs them alongside every mandatory gate through to the reviewed PR", () => {
    const asked = finishStep(attach(implementation(), "implementation", "ses-coder"), "implementation", published(needs()));
    expect(stepOf(asked.state, "implementation").complete).toBe(true);
    const final = approveAll(asked.state);
    expect(final.status).toBe("reviewed_pr");
  });

  test("requested reviewers that are already gates of a complete candidate are not scheduled twice", () => {
    const asked = finishStep(attach(implementation(), "implementation", "ses-coder"), "implementation", published(needs()));
    const agents = running(asked.state).map((id) => asked.state.tasks[id]!.dispatch.agent).sort();
    expect(agents).toEqual(["felix", "milo"]);
    expect(planSteps(asked.state).filter((item) => item.spec.requested)).toHaveLength(0);
  });

  test("a review request without a pushed commit continues the writer instead of blocking", () => {
    const asked = finishStep(implementation(), "implementation", needs());
    expect(dispatchOf(asked.state, "implementation").input).toMatchObject({ type: "continue" });
    expect(ownerHold(asked.state)).toBeNull();
  });

  test("an off-roster or self review request is dropped with a recorded note, not an owner question", () => {
    const asked = finishStep(implementation(), "implementation", published(v2({ status: "partial", summary: "x", needs: [{ capability: "review", agents: ["nobody", "coder"], scope: "x" }] })));
    expect(asked.state.notes.join()).toContain("nobody: no deployed definition");
    expect(ownerHold(asked.state)).toBeNull();
    expect(running(asked.state).map((id) => asked.state.tasks[id]!.dispatch.agent)).toEqual(["felix", "milo"]);
  });
});

describe("outcome routing", () => {
  test("A2: a missing tool is repaired on a fresh session once; the same problem again is held, not retried on new VMs", () => {
    const env = v2({ status: "blocked", summary: "oxlint not installed", environment: { kind: "tool_missing", tool: "oxlint", detail: "command not found" } });
    let state = attach(implementation(), "implementation", "ses-coder");
    const first = finishStep(state, "implementation", env);
    state = first.state;
    const repair = dispatchOf(state, "implementation");
    expect(repair.input).toMatchObject({ type: "environment", problem: { kind: "tool_missing", tool: "oxlint" } });
    expect(repair.resumeSessionId).toBeNull();
    const notes = first.effects.flatMap((effect) => (effect.type === "Note" ? [effect.text] : []));
    expect(notes.join("\n")).toContain("retrying the step on a fresh session");
    expect(statusOf(state, new Map(), 0).headline).not.toBe("waiting_on_you");
    const again = finishStep(state, "implementation", env);
    expect(stepOf(again.state, "implementation").status).toBe("held");
    expect(stepOf(again.state, "implementation").hold?.kind).toBe("environment_repeated");
    expect(dispatched(again.effects)).toHaveLength(0);
    // A different problem is still repaired once on a fresh session.
    const other = finishStep(state, "implementation", v2({ status: "blocked", summary: "no chromium", environment: { kind: "dependency_fetch", tool: "chromium", detail: "download failed" } }));
    expect(dispatchOf(other.state, "implementation").input).toMatchObject({ type: "environment", problem: { tool: "chromium" } });
  });

  test("A3: a validated question holds only its step; independent reads keep running and the answer resumes it", () => {
    const plan = v2({ status: "proposed", summary: "audit first", plan: { basedOn: 1, steps: [
      { id: "audit-a", kind: "read", agent: "planner", scope: "audit A", dependsOn: [] },
      { id: "audit-b", kind: "read", agent: "hugo", scope: "audit B", dependsOn: [] },
      { id: "build", kind: "write", agent: "coder", scope: "build", dependsOn: ["audit-a", "audit-b"] },
    ] } });
    let state = finish(create().state, plan).state;
    state = attach(state, "audit-a", "ses-a");
    const asked = finishStep(state, "audit-a", v2({ status: "done", summary: "?", question: { question: "Support Safari 15?", decision: "Browser support floor", options: ["yes", "no"], default: "no" } }));
    expect(stepOf(asked.state, "audit-a").hold).toMatchObject({ responsibility: "owner" });
    expect(stepOf(asked.state, "audit-b").status).toBe("running");
    expect(asked.state.status).toBe("active");
    const status = statusOf(asked.state, new Map(), 0);
    expect(status.headline).toBe("waiting_on_you");
    expect(renderStatus(status, 0)).toContain("Options: yes / no (default: no)");
    const answered = transition(asked.state, { type: "OwnerReply", actor: "stvya", eventId: "r1", text: "no" });
    const resumed = dispatchOf(answered.state, "audit-a");
    expect(resumed.input).toMatchObject({ type: "answer", text: "no" });
    expect(resumed.resumeSessionId).toBe("ses-a");
  });

  test("A4: legacy and free-text blockers are re-evaluated by the system, never shown as waiting on you", () => {
    let state = attach(implementation(), "implementation", "ses-coder");
    state = finishStep(state, "implementation", { status: "blocked", summary: "Cannot proceed: need a decision", blockers: ["Cannot proceed"] }).state;
    const reask = dispatchOf(state, "implementation");
    expect(reask.input).toMatchObject({ type: "reask" });
    expect(reask.resumeSessionId).toBe("ses-coder");
    expect(ownerHold(state)).toBeNull();
    // A re-ask that did not help is asked again on a fresh session, not held.
    state = finishStep(state, "implementation", { status: "blocked", summary: "still blocked" }).state;
    expect(stepOf(state, "implementation").hold).toBeNull();
    expect(dispatchOf(state, "implementation").input).toMatchObject({ type: "reask" });
    expect(dispatchOf(state, "implementation").resumeSessionId).toBeNull();
  });

  test("unfinished work continues while it pushes; two turns with nothing new pushed end the coding and send the PR on, never a fresh VM", () => {
    let state = attach(implementation(), "implementation", "ses-coder");
    for (let round = 1; round <= 10; round++) {
      state = finishStep(state, "implementation", { ...v2({ status: "partial", summary: "half", remaining: [`item ${round}`] }), headSha: round % 2 ? sha : nextSha, pullRequestUrl: pr }).state;
      const next = dispatchOf(state, "implementation");
      expect(next.input).toMatchObject({ type: "continue", remaining: [`item ${round}`] });
      expect(next.resumeSessionId).toBe("ses-coder");
    }
    // Nothing new pushed, and the list reworded each turn (as agents do): the coordinator decides after two turns.
    state = finishStep(state, "implementation", v2({ status: "partial", summary: "half", remaining: ["Legal review of the policy"] })).state;
    expect(dispatchOf(state, "implementation").resumeSessionId).toBe("ses-coder");
    const decided = finishStep(state, "implementation", v2({ status: "partial", summary: "half", remaining: ["A lawyer should review the policy text"] }));
    state = decided.state;
    const step = stepOf(state, "implementation");
    expect(["parked", "done"]).toContain(step.status);
    expect(step.hold).toBeNull();
    expect(step.fresh).toBe(false);
    expect(state.candidate?.pullRequestUrl).toBe(pr);
    const notes = decided.effects.flatMap((effect) => (effect.type === "Note" ? [effect.text] : []));
    expect(notes.join("\n")).toContain("sends the pull request on");
    expect(notes.join("\n")).toContain("A lawyer should review the policy text");
    expect(notes.join("\n")).not.toContain("fresh session");
    // No new coder session was dispatched for the same list.
    expect(dispatched(decided.effects).filter((dispatch) => dispatch.stepId === "implementation")).toHaveLength(0);
  });

  test("runtime failures retry on a durable timer with the same agent, and old attempts cannot settle", () => {
    let state = attach(implementation(), "implementation", "ses-coder");
    const first = dispatchOf(state, "implementation");
    const failed = finishStep(state, "implementation", runtimeFailure("rate_limited", "429", { retryAfterMs: 120_000 }), 1_000);
    const wake = failed.effects.find((effect) => effect.type === "Wake");
    expect(wake).toMatchObject({ type: "Wake", stepId: "implementation", attempt: 1 });
    expect((wake as { at: number }).at).toBeGreaterThanOrEqual(121_000);
    expect(stepOf(failed.state, "implementation").status).toBe("retry_wait");
    expect(ownerHold(failed.state)).toBeNull();
    expect(statusOf(failed.state, new Map(), 1_000).headline).toBe("retrying");
    expect(transition(failed.state, { type: "RetryDue", stepId: "implementation", attempt: 7, at: 200_000 }).state).toBe(failed.state);
    const retried = transition(failed.state, { type: "RetryDue", stepId: "implementation", attempt: 1, at: 200_000 });
    const second = dispatched(retried.effects)[0]!;
    expect(second.attempt).toBe(2);
    expect(second.definition).toBe(first.definition);
    expect(second.id).not.toBe(first.id);
    expect(finish(retried.state, built(), first.id).state).toBe(retried.state);
    state = retried.state;
    for (let attempt = 2; attempt <= 12; attempt++) {
      state = finishStep(state, "implementation", runtimeFailure("vm_lost", "lost"), 10).state;
      expect(stepOf(state, "implementation").status).toBe("retry_wait");
      state = transition(state, { type: "RetryDue", stepId: "implementation", attempt, at: 10 ** 9 }).state;
    }
    // No retry limit: still retrying on a fresh session.
    expect(stepOf(state, "implementation").hold).toBeNull();
    expect(dispatchOf(state, "implementation").resumeSessionId).toBeNull();
  });

  test("Boat's hourly VM start limit is said plainly, once per wait, and the step starts on its own", () => {
    let state = attach(implementation(), "implementation", "ses-coder");
    const until = Date.parse("2026-12-08T21:26:30Z");
    const waiting = transition(state, { type: "SessionWaiting", dispatchId: dispatchOf(state, "implementation").id, until, at: 1 });
    const notes = waiting.effects.flatMap((effect) => (effect.type === "Note" ? [effect.text] : []));
    expect(notes).toEqual(["Boat's hourly VM start limit is reached. coder (implementation) starts automatically at 21:26 UTC."]);
    expect(renderStatus(statusOf(waiting.state, new Map(), 2), 2)).toContain("starts automatically at 21:26 UTC");
    // The same wait again says nothing.
    expect(transition(waiting.state, { type: "SessionWaiting", dispatchId: dispatchOf(state, "implementation").id, until, at: 2 }).effects).toEqual([]);
    // A session that still gives up on capacity waits for the reset Boat gave: no error wording, no fresh session.
    state = waiting.state;
    const failed = finishStep(state, "implementation", runtimeFailure("no_capacity", "The sandbox could not be created.", { retryAfterMs: 600_000 }), 1_000);
    const text = failed.effects.flatMap((effect) => (effect.type === "Note" ? [effect.text] : [])).join("\n");
    expect(text).toContain("Boat's hourly VM start limit is reached. coder (implementation) starts automatically at");
    expect(text).not.toContain("runtime problem");
    expect(stepOf(failed.state, "implementation")).toMatchObject({ status: "retry_wait", retryAt: 601_000, fresh: false, hold: null });
    expect(failed.effects.find((effect) => effect.type === "Wake")).toMatchObject({ at: 601_000 });
  });

  test("a lost writer is replaced by a fresh session on the same branch, expecting the last published head", () => {
    let state = finishStep(attach(implementation(), "implementation", "ses-coder"), "implementation", { ...v2({ status: "partial", summary: "half", remaining: ["more"] }), headSha: sha, pullRequestUrl: pr }).state;
    state = finishStep(attach(state, "implementation", "ses-coder"), "implementation", runtimeFailure("lost", "session missing", { lifecycle: "lost" })).state;
    state = transition(state, { type: "Tick", at: 10 ** 12 }).state;
    const replacement = dispatchOf(state, "implementation");
    expect(replacement.resumeSessionId).toBeNull();
    expect(replacement.workTarget).toMatchObject({ writeBranch: "agent/feature-1", headSha: sha, pullRequestUrl: pr, mode: "new" });
  });

  test("a compare-and-swap refusal adopts the target's real head for the retry and discards approvals of the old head", () => {
    let state = finishStep(attach(implementation(), "implementation", "ses-coder"), "implementation", { ...v2({ status: "partial", summary: "half", remaining: ["more"] }), headSha: sha, pullRequestUrl: pr }).state;
    const refused = runtimeFailure("work_target_moved", "moved");
    state = finishStep(state, "implementation", { ...refused, facts: { ...refused.facts!, observedHead: nextSha } }).state;
    expect(state.workTarget.headSha).toBe(nextSha);
    expect(stepOf(state, "implementation").status).toBe("retry_wait");
    state = transition(state, { type: "Tick", at: 10 ** 12 }).state;
    const next = dispatchOf(state, "implementation");
    expect(next.resumeSessionId).toBeNull();
    expect(next.workTarget?.headSha).toBe(nextSha);
  });

  test("operator-class runtime errors are held with evidence, not retried and not owner questions", () => {
    const state = finishStep(implementation(), "implementation", runtimeFailure("claude_auth_mismatch", "no credential supplied")).state;
    expect(stepOf(state, "implementation").hold).toMatchObject({ responsibility: "operator", kind: "claude_auth_mismatch" });
    expect(state.status).toBe("blocked");
    expect(ownerHold(state)).toBeNull();
  });
});

describe("plans (slice 5)", () => {
  const policy = makePolicy({ deployed: null, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research" });
  const step = (id: string, kind: string, agent: string, dependsOn: string[] = []) => ({ id, kind: kind as never, agent, scope: id, dependsOn });

  test("only a plan that cannot run is rejected: a cycle, an agent that does not exist, a write by a read-only agent", () => {
    const check = (steps: ReturnType<typeof step>[]) => {
      const result = validatePlan({ basedOn: 1, steps }, policy, { version: 1, fixed: [] });
      return result.ok ? [] : result.rejections.map((item) => item.code);
    };
    expect(check([step("a", "read", "planner", ["b"]), step("b", "read", "planner", ["a"])])).toEqual(["cycle"]);
    expect(check([step("a", "read", "mallory")])).toEqual(["unknown_agent"]);
    expect(check([step("a", "review", "coder")])).toEqual(["capability"]);
    expect(check([step("a", "write", "planner")])).toEqual(["capability"]);
  });

  test("everything else is repaired, not refused", () => {
    const steps = (proposal: ReturnType<typeof step>[], basedOn = 1) => {
      const result = validatePlan({ basedOn, steps: proposal }, policy, { version: 1, fixed: [] });
      if (!result.ok) throw new Error(JSON.stringify(result.rejections));
      return result.steps;
    };
    // Unordered writes run in the proposed order.
    expect(steps([step("a", "write", "coder"), step("b", "write", "felix")]).find((item) => item.id === "b")!.dependsOn).toEqual(["a"]);
    // A review with no write to inspect is a read of the repository; any agent may take a read-only step.
    expect(steps([step("r", "review", "felix")])[0]).toMatchObject({ id: "r", kind: "read", definition: "felix-review" });
    expect(steps([step("q", "read", "iris")])[0]).toMatchObject({ kind: "read", definition: "iris-review" });
    // Unknown dependencies are dropped; a stale basedOn, a gate-like id, a bad id or an empty scope are accepted.
    expect(steps([step("a", "read", "planner", ["missing"])])[0]!.dependsOn).toEqual([]);
    expect(steps([step("gate-felix", "read", "planner")])[0]!.id).toBe("gate-felix");
    expect(steps([step("Bad Id!", "read", "planner")], 0)[0]!.id).toBe("bad-id-");
    expect(steps([{ ...step("a", "read", "planner"), scope: " " }])[0]!.scope).toBe("read step a");
    // No fixed reviewers are added.
    expect(steps([step("a", "write", "coder")]).map((item) => item.id)).toEqual(["a"]);
  });

  test("a feature planned by the earlier version drops its fixed reviewers that never started; started ones finish", () => {
    const old = (state: FeatureState): FeatureState => ({ ...state, policy: { ...state.policy, version: 1 } });
    // Nothing reviewed yet: every fixed reviewer goes, and the writer's work is the end of the plan.
    let state = transition(old(attach(implementation(), "implementation", "ses-coder")), { type: "Tick", at: 1 }).state;
    expect(planSteps(state).some((item) => item.spec.id.startsWith("gate-"))).toBe(false);
    expect(state.policy).toMatchObject({ version: 2, gates: [] });
    state = finishStep(state, "implementation", built()).state;
    expect(state.status).toBe("reviewed_pr");
    // Reviewers already running keep running; the ones that never started are dropped.
    const reviewing = transition(old(review()), { type: "Tick", at: 1 }).state;
    expect(planSteps(reviewing).filter((item) => item.spec.id.startsWith("gate-")).map((item) => item.spec.id)).toEqual(["gate-felix", "gate-milo"]);
    // A fixed reviewer that asked for changes (and the one fenced with it) is not run again; the writer repairs.
    const after = transition(finishStep(reviewing, "gate-felix", changes()).state, { type: "Tick", at: 2 }).state;
    expect(planSteps(after).filter((item) => item.spec.id.startsWith("gate-"))).toEqual([]);
    expect(stepOf(after, "implementation").input).toMatchObject({ type: "repair" });
  });

  test("fixed reviewers, when a deployment configures them, gate the terminal write", () => {
    const withGates = makePolicy({ deployed: null, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research", gates: FIXED_REVIEW_GATES });
    const result = validatePlan({ basedOn: 1, steps: [step("a", "write", "coder"), step("b", "write", "felix", ["a"])] }, withGates, { version: 1, fixed: [] });
    expect(result.ok).toBe(true);
    const ids = result.ok ? result.steps.map((item) => item.id) : [];
    expect(ids).toEqual(["a", "b", "gate-felix", "gate-milo", "gate-iris", "gate-nora", "gate-hugo"]);
    if (result.ok) expect(result.steps.find((item) => item.id === "gate-iris")!.target).toBe("b");
  });

  test("the lead's v2 plan replaces the fixed pipeline: an audit before code, a read-only reviewer for a writer agent", () => {
    const plan = v2({ status: "proposed", summary: "s", plan: { basedOn: 1, steps: [
      step("audit", "read", "planner"), step("build", "write", "coder", ["audit"]), step("security", "review", "felix", ["build"]),
    ] } });
    const state = finish(create().state, plan).state;
    expect(planSteps(state).map((item) => item.spec.id)).toEqual(["brief", "audit", "build", "security", "gate-felix", "gate-milo", "gate-iris", "gate-nora", "gate-hugo"]);
    expect(running(state).map((id) => state.tasks[id]!.dispatch.definition)).toEqual(["planner-research"]);
    expect(stepOf(state, "security").spec.definition).toBe("felix-review");
  });

  test("v1 lead tasks are executed, not ignored", () => {
    const tasks = [
      { id: "audit", agent: "planner", objective: "Audit the settings page", dependsOn: [], acceptanceCriteria: ["List issues"] },
      { id: "fix", agent: "coder", objective: "Fix the settings page", dependsOn: ["audit"], acceptanceCriteria: ["Issues fixed"] },
    ];
    const state = finish(create().state, v2({ status: "proposed", summary: "s", specRevision: "2", tasks })).state;
    expect(stepOf(state, "audit").status).toBe("running");
    expect(stepOf(state, "fix").spec.scope).toContain("Fix the settings page");
    expect(stepOf(state, "gate-iris").spec.target).toBe("fix");
  });

  test("a plan that cannot run is re-asked with typed rejections, every time, never replaced by a default plan", () => {
    const bad = v2({ status: "proposed", summary: "s", plan: { basedOn: 1, steps: [step("x", "write", "mallory")] } });
    let state = attach(create().state, "brief", "ses-alex");
    for (let round = 1; round <= 4; round++) {
      state = finish(state, bad).state;
      const reask = dispatchOf(state, "brief");
      expect(reask.input).toMatchObject({ type: "plan_rejected", rejections: [expect.objectContaining({ code: "unknown_agent" })] });
      expect(reask.resumeSessionId ?? null).toBe(round === 1 ? "ses-alex" : null);
      expect(planSteps(state).map((item) => item.spec.id)).toEqual(["brief"]);
    }
    expect(ownerHold(state)).toBeNull();
  });
});

describe("owner directives (A7)", () => {
  test("an instruction mid-write replans with the lead while the writer keeps running, and the validated diff applies", () => {
    const state = attach(implementation(), "implementation", "ses-coder");
    const directed = transition(state, { type: "OwnerReply", actor: "stvya", eventId: "d1", text: "Also audit the settings page" });
    expect(directed.effects.some((effect) => effect.type === "Stop")).toBe(false);
    const replan = dispatchOf(directed.state, "replan-1");
    expect(replan.agent).toBe("alex");
    expect(replan.input).toMatchObject({ type: "directive", text: "Also audit the settings page" });
    expect(stepOf(directed.state, "implementation").status).toBe("running");
    const basedOn = directed.state.plan.version;
    const revised = finishStep(directed.state, "replan-1", v2({ status: "proposed", summary: "s", plan: { basedOn, steps: [
      { id: "implementation", kind: "write", agent: "coder", scope: "Implement the brief and also fix the settings page audit findings.", dependsOn: ["settings-audit"] },
      { id: "settings-audit", kind: "read", agent: "planner", scope: "Audit the settings page", dependsOn: [] },
    ] } }));
    expect(stepOf(revised.state, "settings-audit").status).toBe("running");
    expect(stepOf(revised.state, "gate-felix").spec.mandatory).toBe(true);
    // The running writer's result predates the change: it continues with the new scope rather than settling it.
    const late = finishStep(revised.state, "implementation", built());
    expect(stepOf(late.state, "implementation").status).not.toBe("parked");
    expect(late.state.candidate?.headSha).toBe(sha);
  });

  test("an instruction while the lead is planning invalidates that plan: the lead is asked again with it, and the stale plan never applies", () => {
    let state = attach(create().state, "brief", "ses-alex");
    state = transition(state, { type: "OwnerReply", actor: "stvya", eventId: "d0", text: "audit first" }).state;
    expect(planSteps(state).map((item) => item.spec.id)).toEqual(["brief"]);
    const stale = finishStep(state, "brief", v2({ status: "proposed", summary: "s", plan: { basedOn: 1, steps: [{ id: "build", kind: "write", agent: "coder", scope: "build", dependsOn: [] }] } }));
    expect(planSteps(stale.state).map((item) => item.spec.id)).toEqual(["brief"]);
    const again = dispatchOf(stale.state, "brief");
    expect(again.resumeSessionId).toBe("ses-alex");
    expect(again.input).toMatchObject({ type: "directive", text: "audit first" });
  });

  test("a replan based on an older plan version is still applied", () => {
    const directed = transition(attach(implementation(), "implementation", "ses"), { type: "OwnerReply", actor: "stvya", eventId: "d1", text: "also audit" });
    const stale = finishStep(directed.state, "replan-1", v2({ status: "proposed", summary: "s", plan: { basedOn: 0, steps: [{ id: "extra-audit", kind: "read", agent: "planner", scope: "audit", dependsOn: [] }] } }));
    expect(stepOf(stale.state, "extra-audit").status).toBe("running");
  });

  test("an explicit repository selection while active restarts discovery there", () => {
    const moved = transition(create().state, { type: "OwnerReply", actor: "stvya", eventId: "e2", text: "repo: res-fortuitae/other" });
    expect(moved.state.repository).toBe("res-fortuitae/other");
    expect(moved.state.stage).toBe("brief");
    expect(moved.effects.map((effect) => effect.type)).toEqual(["Stop", "Note", "Dispatch", "Status"]);
    expect(moved.state.request).toBe("Build feedback form");
  });

  test("finished work is never reopened or canceled by a message", () => {
    const state = approveAll(review());
    expect(state.status).toBe("reviewed_pr");
    expect(transition(state, { type: "Cancel", actor: "stvya", eventId: "c" }).state).toBe(state);
    expect(transition(state, { type: "OwnerReply", actor: "stvya", eventId: "r", text: "more please" }).state).toBe(state);
    expect(transition(state, { type: "OwnerReply", actor: "mallory", eventId: "r2", text: "x" }).state).toBe(state);
  });
});

describe("work target (slice 4)", () => {
  test("every writer attempt targets the feature's one branch; an owner-selected existing PR becomes the target", () => {
    const state = implementation();
    expect(dispatchOf(state, "implementation").workTarget).toMatchObject({ writeBranch: "agent/feature-1", mode: "new", pullRequestUrl: null });
    const selected = transition(attach(state, "implementation", "ses"), { type: "TargetSelected", actor: "stvya", eventId: "t1", pullRequestUrl: `https://github.com/${REPO}/pull/12`, headSha: nextSha, branch: "feature/settings", baseBranch: "main" });
    expect(selected.effects.some((effect) => effect.type === "Stop")).toBe(true);
    const next = dispatchOf(selected.state, "implementation");
    expect(next.workTarget).toMatchObject({ writeBranch: "feature/settings", pullRequestUrl: `https://github.com/${REPO}/pull/12`, headSha: nextSha, mode: "existing", authorizedBy: "owner" });
    expect(next.resumeSessionId).toBeNull();
    expect(transition(state, { type: "TargetSelected", actor: "mallory", eventId: "t2", pullRequestUrl: `https://github.com/${REPO}/pull/12`, headSha: nextSha, branch: "x", baseBranch: null }).state).toBe(state);
    expect(transition(state, { type: "TargetSelected", actor: "stvya", eventId: "t3", pullRequestUrl: "https://github.com/other/repo/pull/1", headSha: nextSha, branch: "x", baseBranch: null }).state).toBe(state);
  });
});

describe("answers", () => {
  const answered: TaskResult = { status: "answered", summary: "The queue drains in FIFO order." };
  test("the lead answering at brief ends the feature without a writer", () => {
    const result = finish(create().state, answered);
    expect(result.state.status).toBe("answered");
    expect(result.state.active).toEqual([]);
    expect(JSON.stringify(result.effects)).toContain("The queue drains in FIFO order.");
    expect(pendingDispatches(result.state)).toEqual([]);
  });
  test("an answer that cannot end the feature only finishes its own step; nothing is held", () => {
    const fromCoder = finish(implementation(), answered).state;
    expect(fromCoder.status).not.toBe("answered");
    expect(ownerHold(fromCoder)).toBeNull();
    const withCandidate = { ...create().state, candidate: { headSha: sha, pullRequestUrl: pr } };
    const late = finish(withCandidate, answered).state;
    expect(late.status).not.toBe("blocked");
    expect(planSteps(late).some((item) => item.hold !== null)).toBe(false);
    expect(finish(create().state, { ...answered, summary: " " }).state.status).not.toBe("blocked");
  });
});

describe("handoff normalization", () => {
  const handoff = { outcome: "completed", summary: "Agent finished", headSha: sha, pushed: true, branch: "agent/feature-1", pullRequest: { url: pr, number: 1 }, structured: null as unknown };
  test("facts and claims stay separate: the narrative is not overwritten and runner facts are kept", () => {
    const write = dispatchOf(implementation(), "implementation");
    const result = normalizeHandoff(write, { ...handoff, summary: "I did not open a PR", structured: { status: "partial", summary: "I did not open a PR", testsRun: ["build NOT run"], followUps: ["wire analytics"] }, models: { requested: "sonnet", reported: "claude-sonnet-4-5", executed: ["claude-sonnet-4-5-20250929"] } }, { createdThisTurn: true });
    expect(result.summary).toBe("I did not open a PR");
    expect(result.facts).toMatchObject({ pushedSha: sha, branch: "agent/feature-1", pullRequest: { url: pr, createdThisTurn: true }, models: { executed: ["claude-sonnet-4-5-20250929"] } });
    expect(result.claim).toEqual({ kind: "progress", remaining: ["wire analytics"], testsRun: ["build NOT run"] });
    expect(result.testsRun).toEqual(["build NOT run"]);
  });
  test("runtime errors are facts with their code, and an agent's claimed SHA never becomes an artifact", () => {
    const write = dispatchOf(implementation(), "implementation");
    expect(normalizeHandoff(write, { ...handoff, outcome: "failed", error: { code: "vm_lost", message: "gone" }, structured: null }).facts).toMatchObject({ lifecycle: "failed", errorCode: "vm_lost" });
    const unpushed = normalizeHandoff(write, { ...handoff, pushed: false, structured: { status: "done", headSha: "f".repeat(40) } });
    expect(unpushed.headSha).toBeUndefined();
    expect(unpushed.facts?.pushedSha).toBeNull();
  });
  test("reviewers' attested SHA is read from their verdict; the inspected commit only from the runner", () => {
    const reviewer = dispatchOf(review(), "gate-felix");
    const read = { ...handoff, pushed: false, pullRequest: null };
    expect(normalizeHandoff(reviewer, { ...read, structured: { verdict: "approve", headSha: sha, evidence: ["tested"] } })).toMatchObject({ status: "approve", headSha: sha, facts: { inspectedSha: null } });
    expect(normalizeHandoff(reviewer, { ...read, structured: { verdict: "approve", evidence: ["tested"] } }).headSha).toBeUndefined();
    expect(normalizeHandoff(reviewer, { ...read, inspected: { startHead: sha, head: sha }, structured: { verdict: "approve", headSha: sha, evidence: ["tested"] } }).facts)
      .toMatchObject({ inspectedSha: sha, inspectedStartSha: sha });
  });

  test("a reviewer that typed the pinned SHA but had another commit checked out does not approve", () => {
    const state = review();
    const felix = dispatchOf(state, "gate-felix");
    const read = { ...handoff, pushed: false, pullRequest: null };
    // The liar: its verdict names the pinned candidate, the runner read a different checkout.
    const lying = normalizeHandoff(felix, { ...read, inspected: { startHead: nextSha, head: nextSha }, structured: { verdict: "approve", headSha: sha, evidence: ["tested"] } });
    const after = transition(state, { type: "AgentFinished", dispatchId: felix.id, result: lying }).state;
    expect(stepOf(after, "gate-felix").approvedSha ?? null).toBeNull();
    expect(stepOf(after, "gate-felix").status).not.toBe("done");
    // Typing the SHA without any runtime attestation proves nothing either.
    const unattested = normalizeHandoff(felix, { ...read, structured: { verdict: "approve", headSha: sha, evidence: ["tested"] } });
    const again = transition(state, { type: "AgentFinished", dispatchId: felix.id, result: unattested }).state;
    expect(stepOf(again, "gate-felix").approvedSha ?? null).toBeNull();
    // A checkout that moved during the review (started on the candidate, ended elsewhere) is not an approval.
    const moved = normalizeHandoff(felix, { ...read, inspected: { startHead: sha, head: nextSha }, structured: { verdict: "approve", headSha: sha, evidence: ["tested"] } });
    expect(stepOf(transition(state, { type: "AgentFinished", dispatchId: felix.id, result: moved }).state, "gate-felix").approvedSha ?? null).toBeNull();
    // The truthful one approves.
    const honest = normalizeHandoff(felix, { ...read, inspected: { startHead: sha, head: sha }, structured: { verdict: "approve", headSha: sha, evidence: ["tested"] } });
    expect(stepOf(transition(state, { type: "AgentFinished", dispatchId: felix.id, result: honest }).state, "gate-felix").approvedSha).toBe(sha);
  });

  test("the runtime says whether this turn opened the pull request, and whether it is a draft; an existing PR is never 'opened' again", () => {
    const write = dispatchOf(implementation(), "implementation");
    const opened = normalizeHandoff(write, { ...handoff, pullRequest: { url: pr, number: 1, draft: false }, pullRequestChange: "created", structured: { status: "done" } }, { createdThisTurn: false });
    expect(opened.facts?.pullRequest).toEqual({ url: pr, number: 1, createdThisTurn: true, draft: false });
    // A retry on the same branch finds the PR open: Board's own guess would say "created", the runtime says otherwise.
    const retried = normalizeHandoff(write, { ...handoff, pullRequest: { url: pr, number: 1, draft: false }, pullRequestChange: "existing", structured: { status: "done" } }, { createdThisTurn: true });
    expect(retried.facts?.pullRequest).toEqual({ url: pr, number: 1, createdThisTurn: false, draft: false });
  });
  test("models are reported truthfully: unknown when not observed, distinct from the requested model", () => {
    let state = attach(implementation(), "implementation", "ses-coder");
    expect(renderStatus(statusOf(state, new Map(), 0), 0)).toContain("model: unknown");
    const write = dispatchOf(state, "implementation");
    state = transition(state, { type: "AgentFinished", dispatchId: write.id, result: normalizeHandoff(write, { ...handoff, structured: { status: "partial", summary: "x", remaining: ["y"] }, models: { requested: "sonnet", reported: null, executed: ["claude-sonnet-4-5"] } }) }).state;
    state = attach(state, "implementation", "ses-coder");
    const text = renderStatus(statusOf(state, new Map(), 0), 0);
    expect(text).toContain("model: claude-sonnet-4-5 (requested sonnet)");
  });
  test("a running turn's live observation shows reported and executed apart; reported alone stays unknown", () => {
    const state = attach(implementation(), "implementation", "ses-coder");
    const id = stepOf(state, "implementation").dispatchId!;
    const observe = (models: { requested: string | null; reported: string | null; executed: string[] }) =>
      renderStatus(statusOf(state, new Map([[id, { sessionStatus: "running", progressedAt: 0, observedAt: 0, heartbeatAt: 0, activeCommand: null, models }]]), 0), 0);
    expect(observe({ requested: "opus", reported: "claude-opus-4-1", executed: [] })).toContain("model: unknown (requested opus; reported claude-opus-4-1)");
    expect(observe({ requested: "opus", reported: "claude-opus-4-1", executed: ["claude-sonnet-4-5-20250929"] })).toContain("model: claude-sonnet-4-5-20250929 (requested opus; reported claude-opus-4-1)");
  });
  test("the PR line says draft or open from GitHub, and 'updated' (not 'opened') when the PR already existed", () => {
    const write = dispatchOf(implementation(), "implementation");
    const base = attach(implementation(), "implementation", "ses-coder");
    const publish = (change: "created" | "existing", draft: boolean | undefined) => transition(base, {
      type: "AgentFinished", dispatchId: write.id,
      result: normalizeHandoff(write, { ...handoff, pullRequest: { url: pr, number: 1, ...(draft === undefined ? {} : { draft }) }, pullRequestChange: change, structured: { status: "done" } }),
    }).state;
    const line = (state: FeatureState) => renderStatus(statusOf(state, new Map(), 0), 0).split("\n").find((text) => text.startsWith("PR:"))!;
    expect(line(publish("created", true))).toContain("(draft, opened by the latest turn,");
    expect(line(publish("existing", false))).toContain("(open (not a draft), updated,");
    expect(line(publish("existing", undefined))).not.toMatch(/draft/);
  });
});

describe("legacy (v1) features", () => {
  const legacyBase = () => {
    const v1 = JSON.parse(JSON.stringify(implementation())) as Record<string, unknown>;
    for (const key of ["schema", "policy", "plan", "directives", "workTarget", "checks", "notes"]) delete v1[key];
    return v1;
  };
  const legacyTask = (stage: string, agent: string, result: TaskResult | null, status = "completed") => ({
    dispatch: { id: `feature-1:3:${stage}:${agent}`, agent, stage, featureId: "feature-1", generation: 3, repository: REPO, request: "Build feedback form", specRevision: "1", candidate: null, context: [] },
    status, sessionId: "ses-legacy", result,
  });

  test("a v1 block from the lead's structured question stays an owner hold; a free-text block becomes system re-evaluation", () => {
    const question = { ...legacyBase(), status: "blocked", stage: "brief", generation: 3, active: ["feature-1:3:brief:alex"], tasks: { "feature-1:3:brief:alex": legacyTask("brief", "alex", { status: "blocked", summary: "?", structured: { status: "needs_input", blockers: [{ question: "CSV or JSON?", reason: "Export format" }] } }) } };
    const upgraded = upgradeFeature(question as unknown as FeatureState);
    expect(ownerHold(upgraded)?.hold?.question?.question).toBe("CSV or JSON?");
    const freeText = { ...legacyBase(), status: "blocked", stage: "implementation", generation: 3, blocker: "The coder needs a reviewer", active: ["feature-1:3:implementation:coder"], tasks: { "feature-1:3:implementation:coder": legacyTask("implementation", "coder", { status: "blocked", summary: "needs a reviewer", structured: { status: "blocked", summary: "needs a reviewer" } }) } };
    const reevaluate = upgradeFeature(freeText as unknown as FeatureState);
    expect(ownerHold(reevaluate)).toBeNull();
    expect(holds(reevaluate)[0]?.hold).toMatchObject({ responsibility: "system", kind: "needs_reevaluation" });
    expect(statusOf(reevaluate, new Map(), 0).headline).toBe("re_evaluating");
    // Re-evaluation is opt-in at rollout; when enabled it re-asks the same session once, request unchanged.
    expect(transition(reevaluate, { type: "Tick", at: 1 }).state).toBe(reevaluate);
    const ticked = transition(reevaluate, { type: "Tick", at: 1, reevaluateLegacy: true });
    const reask = dispatched(ticked.effects)[0]!;
    expect(reask).toMatchObject({ agent: "coder", resumeSessionId: "ses-legacy", input: { type: "reask" }, request: "Build feedback form" });
    expect(transition(ticked.state, { type: "Tick", at: 2, reevaluateLegacy: true }).effects.filter((effect) => effect.type === "Dispatch")).toEqual([]);
  });

  test("a running v1 dispatch still settles after the upgrade", () => {
    const active = { ...legacyBase(), status: "active", stage: "frontend_review", generation: 3, candidate: { headSha: sha, pullRequestUrl: pr },
      active: ["feature-1:3:frontend_review:felix", "feature-1:3:frontend_review:milo"],
      tasks: { "feature-1:3:frontend_review:felix": legacyTask("frontend_review", "felix", null, "running"), "feature-1:3:frontend_review:milo": legacyTask("frontend_review", "milo", null, "running") } };
    let state = upgradeFeature(active as unknown as FeatureState);
    state = transition(state, { type: "AgentFinished", dispatchId: "feature-1:3:frontend_review:felix", result: approve() }).state;
    state = transition(state, { type: "AgentFinished", dispatchId: "feature-1:3:frontend_review:milo", result: approve() }).state;
    expect(running(state).map((id) => state.tasks[id]!.dispatch.agent)).toEqual(["iris"]);
  });
});

test("repository selection accepts explicit confirmations and ignores incidental research references", () => {
  for (const text of ["the repo is StvyaSharma/blog\n\nI want a PR", "it’s StvyaSharma/blog", "StvyaSharma/blog, and I want a PR", "repo: StvyaSharma/blog"]) expect(selectedRepository(text)).toBe("StvyaSharma/blog");
  for (const text of ["Please check access to StvyaSharma/blog", "Compare https://github.com/StvyaSharma/blog", "Use ../blog", "repo: owner/../blog"]) expect(selectedRepository(text)).toBeNull();
});
