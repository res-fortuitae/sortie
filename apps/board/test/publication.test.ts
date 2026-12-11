/**
 * Publication reconciliation: a write step that already published its work keeps that identity across environment
 * repairs, fresh replacement sessions and restarts. A later no-change turn is accepted only after the runner's own
 * checkout reading and GitHub agree with the step's recorded artifact; anything else fails accurately. Recorded
 * incident shape (bd-3120…, paper-reader PR 191) as a generic fixture. Engine + disposable Postgres + fakes.
 */
import { type FeatureState, ownerHold, planSteps, type StepState } from "@sortie/coordinator";
import { describe, expect, test } from "bun:test";
import { featureIdFor, makeEngine } from "../src/Engine.ts";
import { GitHubFailure } from "../src/GitHub.ts";
import { databaseUrl, handoff, type Harness, makeHarness, REPO, SHA } from "./harness.ts";

const suite = databaseUrl ? describe : describe.skip;
const PR = { number: 191, url: `https://github.com/${REPO}/pull/191` };
const NEWER = "c".repeat(40);
const PUBLISH = "Publish the work: no pushed commit and pull request were observed for this step.";

type Session = { id: string; branch: string; payload: { agent: string; inspectHead?: string; expectedHead?: string; workBranch?: string } };
type Respond = (agent: string, step: string, session: Session) => ReturnType<typeof handoff> | null | undefined;

/** The lead's round-1 plan: an auxiliary write, then design work that depends on it, ending in a read for the lead. */
const ROUND_ONE = {
  basedOn: 1,
  steps: [
    { id: "r1-capture-harness", kind: "write", agent: "coder", scope: "Add a screenshot harness; no UI changes.", dependsOn: [] },
    { id: "r1-concept-felix", kind: "review", agent: "felix", scope: "Felix's independent concept.", dependsOn: ["r1-capture-harness"] },
    { id: "r1-concept-milo", kind: "review", agent: "milo", scope: "Milo's independent concept.", dependsOn: ["r1-capture-harness"] },
    { id: "r1-merge", kind: "review", agent: "felix", scope: "Merge both concepts.", dependsOn: ["r1-capture-harness", "r1-concept-felix", "r1-concept-milo"] },
    { id: "r1-challenge", kind: "review", agent: "milo", scope: "Challenge the merged doc.", dependsOn: ["r1-capture-harness", "r1-merge"] },
    { id: "r1-feasibility", kind: "read", agent: "planner", scope: "Feasibility of the merged design.", dependsOn: ["r1-challenge"] },
  ],
};

const CHECKPOINT = "Approve Felix and Milo's round-one direction before the redesign is built?";

/** The runner's own reading of the writer's checkout (`git rev-parse HEAD` before and after the turn). */
const noChange = (agent: string, session: Session, structured: unknown, head = session.payload.expectedHead ?? SHA) =>
  ({ ...handoff({ agent, headSha: null, pushed: false, branch: session.branch, pullRequest: null, structured }), inspected: { startHead: head, head }, pullRequestChange: "none" }) as ReturnType<typeof handoff>;

const ENVIRONMENT = { status: "blocked", summary: "Captures need a network.", testsRun: [], followUps: [], environment: { kind: "service_unavailable", tool: "network", detail: "Chromium reports offline." } };
const COMPLETE = { status: "done", summary: "The capture spec is already committed; I changed nothing this turn.", testsRun: ["git status (clean)"], followUps: [] };

/** Agents behave as in the incident unless `override` answers; null leaves the session running. */
const incident = (override: Respond = () => undefined): Respond => (agent, step, session) => {
  const special = override(agent, step, session);
  if (special !== undefined) return special;
  if (agent === "alex") {
    if (step === "brief") return handoff({ agent, structured: { status: "proposed", summary: "round 1", specRevision: "1", plan: ROUND_ONE } });
    // The lead's continuation after round 1: the owner's checkpoint, as a typed question.
    return handoff({ agent, structured: { status: "needs_input", summary: "Round 1 is ready for the owner.", specRevision: "1", openQuestions: [], blockers: [{ question: CHECKPOINT, decision: "Round-one design direction", options: ["approve", "revise"] }] } });
  }
  if (agent === "planner-research") return handoff({ agent, structured: { summary: "feasible", steps: [], openQuestions: [] } });
  if (agent === "hugo-research") return handoff({ agent, structured: { status: "done", summary: "no data", testsRun: [], followUps: [] } });
  if (agent === "coder") {
    // Attempt 1 published the harness and the PR, then reported an environment problem; every replacement session
    // finds the work already on the branch and changes nothing.
    if (session.payload.expectedHead === undefined) return handoff({ agent, headSha: SHA, pushed: true, branch: session.branch, pullRequest: PR, structured: ENVIRONMENT });
    return noChange(agent, session, COMPLETE);
  }
  const head = session.payload.inspectHead ?? SHA;
  return handoff({ agent, headSha: head, structured: { verdict: "approve", headSha: head, summary: "ok", evidence: [`${agent} checked ${head}`] } });
};

const drive = async (h: Harness, respond: Respond, until: () => Promise<boolean> | boolean = () => false, rounds = 40) => {
  for (let round = 0; round < rounds; round++) {
    await h.pass();
    if (await until()) return;
    const running = h.sortie.running();
    if (running.length === 0) return;
    for (const session of running) {
      const result = respond(session.payload.agent, session.payload.metadata?.["step"] ?? "", session as unknown as Session);
      if (result !== null && result !== undefined) h.sortie.finish(session.id, result);
    }
  }
};

const stateOf = (h: Harness, taskId: string): Promise<FeatureState> => h.run(h.store.loadFeature(featureIdFor(taskId))).then((state) => state!);
const stepOf = (state: FeatureState, id: string): StepState => planSteps(state).find((step) => step.spec.id === id)!;
const newTask = async (h: Harness, text = "Redesign the homepage") => (await h.team.tasks.create("features", { text })).task.id;
const replies = async (h: Harness, taskId: string) => (await h.team.thread(taskId, { limit: 100 })).replies.map((reply) => reply.text);
const sessionsOf = (h: Harness, agent: string, step: string) => h.sortie.byAgent(agent).filter((session) => session.payload.metadata?.["step"] === step);
const pushes = (h: Harness) => h.sortie.byAgent("coder").filter((session) => session.handoff?.pushed === true).length;

/** Drive until the harness step leaves its first no-change turn (accepted, continued or held). */
const untilHarnessSettles = (h: Harness, taskId: string, attempts = 2) => async () => {
  const state = await stateOf(h, taskId);
  const harness = stepOf(state, "r1-capture-harness");
  return harness !== undefined && harness.attempt >= attempts && harness.status !== "running" && harness.status !== "waiting";
};


suite("publication reconciliation", () => {
  test("a replacement writer session that finds its published work unchanged is accepted from runtime facts and GitHub, not held for no progress", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, incident(), async () => sessionsOf(h, "felix-review", "r1-concept-felix").length > 0 || (await stateOf(h, taskId)).status === "blocked");
      const state = await stateOf(h, taskId);
      const harness = stepOf(state, "r1-capture-harness");
      expect(harness.hold).toBeNull();
      expect(state.status).not.toBe("blocked");
      expect(harness.sha).toBe(SHA);
      expect(state.candidate).toEqual({ headSha: SHA, pullRequestUrl: PR.url });
      // The design concepts run at the published head; nothing new was pushed and no second PR was opened.
      expect(sessionsOf(h, "felix-review", "r1-concept-felix")[0]!.payload.inspectHead).toBe(SHA);
      expect(pushes(h)).toBe(1);
      expect((await replies(h, taskId)).some((text) => text.includes(PUBLISH))).toBe(false);
    } finally { await h.close(); }
  });

  test("a complete auxiliary write does not start the final product gates; the lead's checkpoint reaches the owner", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, incident(), async () => ownerHold(await stateOf(h, taskId)) !== null);
      const state = await stateOf(h, taskId);
      const hold = ownerHold(state);
      expect(hold?.hold?.question?.question).toBe(CHECKPOINT);
      expect(state.status).toBe("blocked");
      expect(state.status).not.toBe("reviewed_pr");
      // Round 1 ran in order at the published head; the mandatory product gates did not run on the harness.
      for (const step of ["r1-concept-felix", "r1-concept-milo", "r1-merge", "r1-challenge", "r1-feasibility"]) expect(stepOf(state, step).status).toBe("done");
      for (const gate of ["gate-felix", "gate-milo", "gate-iris", "gate-nora", "gate-hugo"]) expect(stepOf(state, gate).status).toBe("waiting");
      expect(h.sortie.byAgent("iris-review")).toHaveLength(0);
      expect(pushes(h)).toBe(1);
      expect((await h.team.thread(taskId, { limit: 1 })).message.task?.state).toBe("blocked");
    } finally { await h.close(); }
  });

  test("real unpublished work is never complete: a writer that never pushed is asked to publish, not reviewed", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, incident((agent, _step, session) => agent === "coder" ? noChange(agent, session, COMPLETE, SHA) : undefined), untilHarnessSettles(h, taskId, 1));
      const harness = stepOf(await stateOf(h, taskId), "r1-capture-harness");
      expect(harness.sha).toBeNull();
      expect(harness.lastOutcome).toBe("work_progress");
      expect(harness.input).toEqual({ type: "continue", remaining: [PUBLISH] });
      expect(h.sortie.byAgent("felix-review")).toHaveLength(0);
    } finally { await h.close(); }
  });

  test("a checkout that moved past the published head without a push is unpublished work, not completion", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, incident((agent, _step, session) => agent === "coder" && session.payload.expectedHead !== undefined ? noChange(agent, session, COMPLETE, NEWER) : undefined), untilHarnessSettles(h, taskId));
      const harness = stepOf(await stateOf(h, taskId), "r1-capture-harness");
      expect(harness.lastOutcome).toBe("work_progress");
      expect(harness.input?.type).toBe("continue");
      expect(JSON.stringify(harness.input)).toContain(`the checkout is at ${NEWER}`);
      expect(h.sortie.byAgent("felix-review")).toHaveLength(0);
    } finally { await h.close(); }
  });

  test("a pull request on another branch is a publication mismatch for the operator, never an owner question or a no-progress loop", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      // The replacement session started on the right branch; by the time its turn ends GitHub shows the PR elsewhere.
      await drive(h, incident((agent, _step, session) => {
        if (agent === "coder" && session.payload.expectedHead !== undefined) h.github.set(PR.url, { headRef: "someone/else" });
        return undefined;
      }), untilHarnessSettles(h, taskId));
      const state = await stateOf(h, taskId);
      const harness = stepOf(state, "r1-capture-harness");
      expect(harness.hold).toMatchObject({ kind: "publication_mismatch", responsibility: "operator" });
      expect(ownerHold(state)).toBeNull();
      expect(h.sortie.byAgent("felix-review")).toHaveLength(0);
    } finally { await h.close(); }
  });

  test("a pull request from another repository is refused as a fork, not accepted", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, incident((agent, _step, session) => {
        if (agent === "coder" && session.payload.expectedHead !== undefined) h.github.set(PR.url, { headRepository: "someone/demo" });
        return undefined;
      }), untilHarnessSettles(h, taskId));
      const harness = stepOf(await stateOf(h, taskId), "r1-capture-harness");
      expect(harness.hold).toMatchObject({ kind: "pull_request_fork", responsibility: "owner" });
      expect(h.sortie.byAgent("felix-review")).toHaveLength(0);
    } finally { await h.close(); }
  });

  test("a closed pull request fails accurately with its real reason, not as missing publication", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, incident((agent, _step, session) => {
        if (agent === "coder" && session.payload.expectedHead !== undefined) h.github.set(PR.url, { state: "closed" });
        return undefined;
      }), untilHarnessSettles(h, taskId));
      const harness = stepOf(await stateOf(h, taskId), "r1-capture-harness");
      expect(harness.hold?.kind).toBe("pull_request_closed");
      expect(harness.hold?.reason).toContain("closed");
      expect(JSON.stringify(harness.hold)).not.toContain(PUBLISH);
      expect(h.sortie.byAgent("felix-review")).toHaveLength(0);
    } finally { await h.close(); }
  });

  test("a newer push to the work branch is continued from, and reviews run at the new head only", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      let moved = false;
      const respond = incident((agent, _step, session) => {
        if (agent !== "coder" || session.payload.expectedHead === undefined || moved) return undefined;
        // Someone pushed to the branch outside Board while the replacement session ran.
        moved = true;
        h.github.set(PR.url, { headSha: NEWER });
        h.sortie.state.remoteHeads.set(session.branch, NEWER);
        return noChange(agent, session, COMPLETE, SHA);
      });
      const reviewed = async () => sessionsOf(h, "felix-review", "r1-concept-felix").length > 0;
      await drive(h, respond, reviewed);
      // The step waits out its runtime retry, then continues on a fresh session from the moved head.
      expect(stepOf(await stateOf(h, taskId), "r1-capture-harness")).toMatchObject({ status: "retry_wait", retryCode: "work_target_moved", sha: NEWER });
      expect(h.sortie.byAgent("felix-review")).toHaveLength(0);
      h.clock.offset += 31 * 60_000;
      await drive(h, respond, reviewed);
      const state = await stateOf(h, taskId);
      expect(stepOf(state, "r1-capture-harness").sha).toBe(NEWER);
      expect(state.candidate?.headSha).toBe(NEWER);
      expect(h.sortie.byAgent("coder").at(-1)!.payload.expectedHead).toBe(NEWER);
      expect(sessionsOf(h, "felix-review", "r1-concept-felix").map((session) => session.payload.inspectHead)).toEqual([NEWER]);
      expect(pushes(h)).toBe(1);
    } finally { await h.close(); }
  });

  test("GitHub being unavailable waits, then retries; it never accepts unverified work and never holds", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, incident((agent, _step, session) => {
        if (agent === "coder" && session.payload.expectedHead !== undefined) h.github.state.failure = new GitHubFailure({ kind: "retryable", code: "http_502" });
        return undefined;
      }), async () => h.sortie.byAgent("coder").length >= 2 && h.sortie.running().length === 0);
      await h.pass();
      expect(stepOf(await stateOf(h, taskId), "r1-capture-harness").status).toBe("running");
      h.clock.offset += 11 * 60_000;
      await h.pass();
      const harness = stepOf(await stateOf(h, taskId), "r1-capture-harness");
      expect(harness.hold).toBeNull();
      expect(harness.retryCode).toBe("publication_unverified");
      expect(h.sortie.byAgent("felix-review")).toHaveLength(0);
    } finally { await h.close(); }
  });

  test("a feature held by the old false publication hold is recovered by reconciliation, once, across a restart", async () => {
    const h = await makeHarness();
    try {
      // Reproduce the stored shape of the incident: GitHub could not be asked, so the step is held …
      const taskId = await newTask(h);
      await drive(h, incident((agent, _step, session) => {
        if (agent === "coder" && session.payload.expectedHead !== undefined) h.github.state.failure = new GitHubFailure({ kind: "auth", code: "forbidden" });
        return undefined;
      }), untilHarnessSettles(h, taskId));
      // … then rewritten (test database only) into what the previous version stored: the "no progress" hold, the
      // step without its own publication record, and facts without the newer checkout and GitHub observations.
      const held = await stateOf(h, taskId);
      const legacy = JSON.parse(JSON.stringify(held)) as FeatureState & { plan: { steps: Record<string, Record<string, unknown>> }; tasks: Record<string, { result: { facts: Record<string, unknown> } | null }> };
      const step = legacy.plan.steps["r1-capture-harness"]!;
      delete step["published"];
      step["status"] = "held";
      step["retryAt"] = null;
      step["retryCode"] = null;
      step["sha"] = null;
      step["lastOutcome"] = "work_progress";
      step["input"] = { type: "continue", remaining: [PUBLISH] };
      step["hold"] = { at: 1, kind: "no_progress", reason: "The unfinished work made no progress across rounds (same commit and remaining items).", evidence: [PUBLISH], question: null, responsibility: "operator" };
      for (const task of Object.values(legacy.tasks)) {
        const facts = task.result?.facts as Record<string, unknown> | undefined;
        if (facts !== undefined) { delete facts["checkedOutSha"]; delete facts["publication"]; }
      }
      await h.run(h.store.updateFeature(held.version, { state: { ...legacy, status: "blocked", version: held.version + 1 } as FeatureState, effects: [] }));
      h.github.reset();
      expect(ownerHold(await stateOf(h, taskId))).toBeNull();

      // The new version reconciles it from the live session view and GitHub: no new session, push or PR.
      const coderSessions = h.sortie.byAgent("coder").length;
      await h.pass();
      const recovered = await stateOf(h, taskId);
      const harness = stepOf(recovered, "r1-capture-harness");
      expect(harness.hold).toBeNull();
      expect(harness.status).toBe("parked");
      expect(harness.sha).toBe(SHA);
      expect(sessionsOf(h, "felix-review", "r1-concept-felix")).toHaveLength(1);
      expect(sessionsOf(h, "milo-review", "r1-concept-milo")).toHaveLength(1);
      expect(h.sortie.byAgent("iris-review")).toHaveLength(0);
      expect(h.sortie.byAgent("coder")).toHaveLength(coderSessions);
      expect(pushes(h)).toBe(1);
      expect((await replies(h, taskId)).filter((text) => text.includes("Board verified r1-capture-harness's published work"))).toHaveLength(1);

      // Repeated passes and a restarted engine change nothing more.
      await h.pass(3);
      const restarted = makeEngine({ config: h.config, store: h.store, links: h.links, board: h.team, sortie: h.sortie.port, slack: null, slackStatus: null, github: h.github.port, now: () => Date.now() + h.clock.offset });
      await h.run(restarted.pass("restarted-worker"));
      const after = await stateOf(h, taskId);
      expect(sessionsOf(h, "felix-review", "r1-concept-felix")).toHaveLength(1);
      expect(Object.keys(after.tasks).filter((id) => id.includes("r1-capture-harness"))).toHaveLength(Object.keys(recovered.tasks).filter((id) => id.includes("r1-capture-harness")).length);
      expect((await replies(h, taskId)).filter((text) => text.includes("Board verified r1-capture-harness's published work"))).toHaveLength(1);
    } finally { await h.close(); }
  });

  test("a step that keeps reporting unpublished work is restarted on fresh sessions, never held, never reviewed", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      // Never pushed: there is nothing to review, so the work continues; a stuck session is replaced by a fresh one.
      await drive(h, incident((agent, _step, session) => agent === "coder" ? noChange(agent, session, COMPLETE, SHA) : undefined), async () => h.sortie.byAgent("coder").length >= 4);
      const state = await stateOf(h, taskId);
      expect(stepOf(state, "r1-capture-harness").hold).toBeNull();
      expect(state.status).toBe("active");
      expect(h.sortie.byAgent("coder").length).toBeGreaterThanOrEqual(3);
      expect(h.sortie.byAgent("felix-review")).toHaveLength(0);
    } finally { await h.close(); }
  });
});
