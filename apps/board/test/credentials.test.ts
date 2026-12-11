/**
 * A revoked Boat-managed Claude credential: Boat injects `CLAUDE_CODE_OAUTH_TOKEN` when it creates a VM and refreshes the
 * sign-in later, so a long-running session can fail with "OAuth token revoked" while a fresh VM authenticates. Board
 * retries such steps on fresh sessions, without a limit, and recovers steps an earlier version held, once. Recorded incident
 * shape (turborepo feature, reviewers requested by the coder) as a generic fixture. Engine + disposable Postgres + fakes.
 */
import { type FeatureState, planSteps, type StepState } from "@sortie/coordinator";
import { describe, expect, test } from "bun:test";
import { featureIdFor, makeEngine } from "../src/Engine.ts";
import { databaseUrl, handoff, type Harness, makeHarness, REPO, SHA } from "./harness.ts";

const suite = databaseUrl ? describe : describe.skip;
const PR = { number: 104, url: `https://github.com/${REPO}/pull/104` };
const REVIEWERS = ["milo-review", "felix-review", "iris-review"];
/** The review steps whose session failed Claude authentication. */
const authFailed = (state: FeatureState) => planSteps(state).filter((step) => step.retryCode === "claude_auth_expired").map((step) => step.spec.id);

type Session = { id: string; branch: string; payload: { agent: string; inspectHead?: string } };
type Respond = (agent: string, step: string, session: Session) => ReturnType<typeof handoff> | null | undefined;

const revoked = (agent: string) => ({
  ...handoff({ agent, outcome: "failed", summary: "" }),
  error: { code: "claude_auth_expired", message: "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator." },
}) as ReturnType<typeof handoff>;

/** The coder publishes and asks for Milo, Felix and Iris; everyone else behaves normally unless `override` answers. */
const agents = (override: Respond = () => undefined): Respond => (agent, step, session) => {
  const special = override(agent, step, session);
  if (special !== undefined) return special;
  if (agent === "alex") return handoff({ agent, structured: { status: "proposed", summary: "brief", specRevision: "1" } });
  if (agent === "planner-research") return handoff({ agent, structured: { summary: "feasible", steps: [], openQuestions: [] } });
  if (agent === "hugo-research") return handoff({ agent, structured: { status: "done", summary: "no data", testsRun: [], followUps: [] } });
  if (agent === "coder") {
    return handoff({ agent, headSha: SHA, pushed: true, branch: session.branch, pullRequest: PR, structured: {
      status: "partial", summary: "UI audit fixes", testsRun: ["bun test"], followUps: [],
      needs: [{ capability: "review", agents: ["milo", "felix"], scope: "UI", why: "UI change" }, { capability: "verify", agents: ["iris"], scope: "browser pass", why: "QA" }],
    } });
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
      if (result !== null && result !== undefined) h.sortie.finish(session.id, result, result.outcome === "failed" ? "failed" : "completed");
    }
  }
};

const stateOf = (h: Harness, taskId: string): Promise<FeatureState> => h.run(h.store.loadFeature(featureIdFor(taskId))).then((state) => state!);
const stepOf = (state: FeatureState, id: string): StepState => planSteps(state).find((step) => step.spec.id === id)!;
const newTask = async (h: Harness) => (await h.team.tasks.create("features", { text: "Audit the UI" })).task.id;
const reviewerSessions = (h: Harness) => REVIEWERS.flatMap((agent) => h.sortie.byAgent(agent));
const replies = async (h: Harness, taskId: string) => (await h.team.thread(taskId, { limit: 100 })).replies.map((reply) => reply.text);

suite("revoked Claude credentials", () => {
  test("reviewers whose credential was revoked mid-session are retried on fresh sessions and finish, with no operator hold", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      // Each reviewer's first session fails Claude authentication; its later sessions authenticate.
      const revokedAgents = new Set<string>();
      const respond = agents((agent) => {
        if (!REVIEWERS.includes(agent) || revokedAgents.has(agent)) return undefined;
        revokedAgents.add(agent);
        return revoked(agent);
      });
      await drive(h, respond);
      let state = await stateOf(h, taskId);
      const REQUESTED = authFailed(state);
      expect(REQUESTED.length).toBeGreaterThan(0);
      for (const id of REQUESTED) expect(stepOf(state, id)).toMatchObject({ status: "retry_wait", retryCode: "claude_auth_expired", hold: null });
      expect(state.status).toBe("active");
      const failed = new Set(reviewerSessions(h).map((session) => session.id));
      h.clock.offset += 31 * 60_000;
      await drive(h, respond, async () => { const seen = await stateOf(h, taskId); return REQUESTED.every((id) => stepOf(seen, id)?.status === "done"); });
      state = await stateOf(h, taskId);
      for (const id of REQUESTED) expect(stepOf(state, id).status).toBe("done");
      // Each requested reviewer ran again on a new session (a new VM with the current credential).
      for (const id of REQUESTED) expect(reviewerSessions(h).filter((session) => !failed.has(session.id) && session.payload.metadata?.["step"] === id).length).toBeGreaterThanOrEqual(1);
      expect(planSteps(state).some((step) => step.hold !== null)).toBe(false);
    } finally { await h.close(); }
  });

  test("when fresh sessions also fail to authenticate, the step keeps retrying on new sessions and is never held", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      const respond = agents((agent) => agent === "milo-review" ? revoked(agent) : undefined);
      for (let round = 0; round < 6; round++) {
        await drive(h, respond, async () => (await stateOf(h, taskId)).status === "blocked");
        h.clock.offset += 31 * 60_000;
      }
      const state = await stateOf(h, taskId);
      expect(state.status).toBe("active");
      expect(planSteps(state).some((step) => step.hold !== null)).toBe(false);
      expect(h.sortie.byAgent("milo-review").length).toBeGreaterThan(3);
    } finally { await h.close(); }
  });

  test("reviewers an earlier version held for an operator are recovered once by reconciliation, on fresh sessions, across a restart", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      const revokedAgents = new Set<string>();
      await drive(h, agents((agent) => {
        if (!REVIEWERS.includes(agent) || revokedAgents.has(agent)) return undefined;
        revokedAgents.add(agent);
        return revoked(agent);
      }));
      // Rewrite (test database only) into what the previous version stored: each reviewer held for an operator.
      const current = await stateOf(h, taskId);
      const REQUESTED = authFailed(current);
      expect(REQUESTED.length).toBeGreaterThan(0);
      const legacy = JSON.parse(JSON.stringify(current)) as FeatureState;
      for (const id of REQUESTED) {
        const step = legacy.plan.steps[id] as unknown as Record<string, unknown>;
        Object.assign(step, { status: "held", retryAt: null, retryCode: null, fresh: false, responsibility: "operator", lastOutcome: "unrecoverable_system_failure",
          hold: { at: 1, kind: "claude_auth_expired", reason: "Failed to authenticate: OAuth token revoked.", evidence: [], question: null, responsibility: "operator" },
          counters: { ...(step["counters"] as object), infra: 0, credentials: undefined } });
      }
      await h.run(h.store.updateFeature(current.version, { state: { ...legacy, status: "blocked", version: current.version + 1 } as FeatureState, effects: [] }));
      const before = new Set(reviewerSessions(h).map((session) => session.id));

      await h.pass(2);
      let state = await stateOf(h, taskId);
      for (const id of REQUESTED) expect(stepOf(state, id)).toMatchObject({ status: "retry_wait", hold: null, fresh: true });
      expect(state.status).toBe("active");
      expect((await replies(h, taskId)).filter((text) => text.includes("Board now retries that on a fresh session"))).toHaveLength(REQUESTED.length);
      // Repeated passes and a restarted engine do not reclassify again.
      await h.pass(2);
      const restarted = makeEngine({ config: h.config, store: h.store, links: h.links, board: h.team, sortie: h.sortie.port, slack: null, slackStatus: null, github: h.github.port, now: () => Date.now() + h.clock.offset });
      await h.run(restarted.pass("restarted-worker"));
      expect((await replies(h, taskId)).filter((text) => text.includes("Board now retries that on a fresh session"))).toHaveLength(REQUESTED.length);
      // The retries run on new sessions and finish.
      h.clock.offset += 31 * 60_000;
      await drive(h, agents(), async () => { const seen = await stateOf(h, taskId); return REQUESTED.every((id) => stepOf(seen, id)?.status === "done"); });
      state = await stateOf(h, taskId);
      for (const id of REQUESTED) expect(stepOf(state, id).status).toBe("done");
      expect(reviewerSessions(h).filter((session) => !before.has(session.id) && REQUESTED.includes(session.payload.metadata?.["step"] ?? "")).length).toBeGreaterThanOrEqual(REQUESTED.length);
    } finally { await h.close(); }
  });
});
