/**
 * Platform orchestration acceptance: typed outcomes routed by the scheduler, runtime recovery with fencing, the work
 * target, and the shared status on Board and Slack. Engine + disposable Postgres + fake Sortie/Board/Slack/GitHub.
 * Recorded incident shapes appear only as generic fixtures (a coder asking for reviewers, a missing linter, a lost VM).
 */
import { type FeatureState, ownerHold, planSteps } from "@sortie/coordinator";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { featureIdFor, makeEngine, SlackPostFailed, type SlackStatus } from "../src/Engine.ts";
import type { SlackThread } from "../src/Links.ts";
import { databaseUrl, handoff, type Harness, makeHarness, REPO, SHA } from "./harness.ts";

const suite = databaseUrl ? describe : describe.skip;
const PR = { number: 7, url: `https://github.com/${REPO}/pull/7` };
const NEXT = "b".repeat(40);
const THREAD: SlackThread = { team: "T1", channel: "C1", thread: "100.1" };

type Respond = (agent: string, step: string, session: { id: string; branch: string }) => ReturnType<typeof handoff> | null;

/** Agents behave normally unless `override` answers for them; null leaves the session running. */
const normal = (override: Respond = () => undefined as never): Respond => (agent, step, session) => {
  const special = override(agent, step, session);
  if (special !== undefined) return special;
  if (agent === "alex") return handoff({ agent, structured: { status: "proposed", summary: "brief", specRevision: "2", repository: null, tasks: [], blockers: [], candidate: null } });
  if (agent === "planner-research") return handoff({ agent, structured: { summary: "feasible", steps: [], openQuestions: [] } });
  if (agent === "hugo-research") return handoff({ agent, structured: { status: "done", summary: "no data", testsRun: [], followUps: [] } });
  if (agent === "coder") return handoff({ agent, headSha: SHA, pushed: true, branch: session.branch, pullRequest: PR, structured: { status: "done", summary: "built", testsRun: ["bun test"], followUps: [] } });
  return handoff({ agent, headSha: SHA, structured: { verdict: "approve", headSha: SHA, summary: "ok", evidence: [`${agent} checked ${SHA}`] } });
};

const drive = async (h: Harness, respond: Respond, until: () => Promise<boolean> | boolean = () => false, rounds = 40) => {
  for (let round = 0; round < rounds; round++) {
    await h.pass();
    if (await until()) return;
    const running = h.sortie.running();
    if (running.length === 0) return;
    for (const session of running) {
      const result = respond(session.payload.agent, session.payload.metadata?.["step"] ?? "", { id: session.id, branch: session.branch });
      if (result !== null) h.sortie.finish(session.id, result);
    }
  }
};

const stateOf = (h: Harness, taskId: string): Promise<FeatureState> => h.run(h.store.loadFeature(featureIdFor(taskId))).then((state) => state!);
const taskState = async (h: Harness, taskId: string) => (await h.team.thread(taskId, { limit: 1 })).message.task?.state;
const replies = async (h: Harness, taskId: string) => (await h.team.thread(taskId, { limit: 100 })).replies.map((reply) => reply.text);
const released = async (h: Harness) => { await h.pool.query("UPDATE sortie_coordinator.outbox SET available_at = now() WHERE completed_at IS NULL"); };
const newTask = async (h: Harness, text = "Add a feedback form") => (await h.team.tasks.create("features", { text })).task.id;

suite("orchestration acceptance", () => {
  test("a coder that asks for frontend review gets Felix and Milo automatically at its pushed SHA, with no owner message", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      let asked = false;
      await drive(h, normal((agent, _step, session) => {
        if (agent !== "coder" || asked) return undefined as never;
        asked = true;
        return handoff({ agent, headSha: SHA, pushed: true, branch: session.branch, pullRequest: PR, structured: {
          status: "partial", summary: "Implementation ready; needs frontend and accessibility review", testsRun: ["bun test"], followUps: [],
          needs: [{ capability: "review", agents: ["felix", "milo"], scope: "the feedback form", why: "UI change" }],
        } });
      }), async () => h.sortie.byAgent("felix-review").length > 0);
      const state = await stateOf(h, taskId);
      expect(ownerHold(state)).toBeNull();
      expect(await taskState(h, taskId)).not.toBe("blocked");
      const felix = h.sortie.byAgent("felix-review")[0]!;
      expect(felix.payload.prompt).toContain(`Expected head SHA: ${SHA}`);
      expect(felix.payload.baseBranch).toBe(`agent/${featureIdFor(taskId)}`);
      expect(h.sortie.byAgent("milo-review")).toHaveLength(1);
      expect((await replies(h, taskId)).some((text) => text.includes("Board scheduled them"))).toBe(true);
      // The loop then runs every gate to a reviewed PR with the one coder session.
      await drive(h, normal());
      expect((await stateOf(h, taskId)).status).toBe("reviewed_pr");
      expect(h.sortie.byAgent("coder")).toHaveLength(1);
    } finally { await h.close(); }
  });

  test("unfinished work continues on the writer's own session without the owner", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, normal((agent, _step, session) => agent === "coder"
        ? handoff({ agent, headSha: SHA, pushed: true, branch: session.branch, pullRequest: PR, structured: { status: "partial", summary: "half", testsRun: [], followUps: ["wire the endpoint"] } })
        : undefined as never), async () => (h.sortie.byAgent("coder")[0]?.messages.length ?? 0) >= 2);
      const coder = h.sortie.byAgent("coder");
      expect(coder).toHaveLength(1);
      expect(coder[0]!.messages[0]!.text).toContain("wire the endpoint");
      const state = await stateOf(h, taskId);
      expect(ownerHold(state)).toBeNull();
      expect(state.candidate).toEqual({ headSha: SHA, pullRequestUrl: PR.url });
    } finally { await h.close(); }
  });

  test("a missing tool is repaired by the platform on a fresh session on the same branch, never asked of the owner", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      let broken = true;
      await drive(h, normal((agent, _step, session) => agent === "coder" && broken
        ? (broken = false, handoff({ agent, headSha: SHA, pushed: true, branch: session.branch, pullRequest: PR, structured: { status: "blocked", summary: "oxlint not installed", testsRun: [], followUps: [], environment: { kind: "tool_missing", tool: "oxlint", detail: "command not found" } } }))
        : undefined as never), async () => h.sortie.byAgent("coder").length >= 2);
      const [first, second] = h.sortie.byAgent("coder");
      expect(second!.payload.workBranch).toBe(first!.branch);
      expect(second!.payload.expectedHead).toBe(SHA);
      expect(second!.payload.prompt).toContain("tool_missing for oxlint");
      expect(ownerHold(await stateOf(h, taskId))).toBeNull();
      expect(await taskState(h, taskId)).not.toBe("blocked");
      await drive(h, normal());
      expect((await stateOf(h, taskId)).status).toBe("reviewed_pr");
    } finally { await h.close(); }
  });

  test("a genuine owner question holds on Board and waits; nothing else is dispatched until the answer", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, normal((agent, _step, session) => agent === "coder"
        ? handoff({ agent, headSha: SHA, pushed: true, branch: session.branch, pullRequest: PR, structured: { status: "blocked", summary: "?", testsRun: [], followUps: [], question: { question: "Support Safari 15?", decision: "Browser support floor", options: ["yes", "no"], default: "no" } } })
        : undefined as never), async () => ownerHold(await stateOf(h, taskId)) !== null);
      await h.pass(2);
      const sessions = h.sortie.sessions.size;
      expect(await taskState(h, taskId)).toBe("blocked");
      const status = await h.run(h.engine.converse(taskId, "s1", "status"));
      expect(status.reply).toContain("waiting on you");
      expect(status.reply).toContain("Options: yes / no (default: no)");
      await h.pass(3);
      expect(h.sortie.sessions.size).toBe(sessions);
      await h.team.reply(taskId, { text: "no" });
      await h.pass(2);
      expect(await taskState(h, taskId)).toBe("claimed");
      expect(h.sortie.byAgent("coder")[0]!.messages.at(-1)!.text).toContain("Answer (owner's words): no");
    } finally { await h.close(); }
  });

  test("a lost writer VM is fenced and replaced on the same branch after its timer; a quiet live writer is left running", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      let first = true;
      await drive(h, normal((agent, _step, session) => agent === "coder" && first
        ? (first = false, handoff({ agent, headSha: SHA, pushed: true, branch: session.branch, pullRequest: PR, structured: { status: "partial", summary: "half", testsRun: [], followUps: ["finish"] } }))
        : agent === "coder" ? null : undefined as never), async () => (h.sortie.byAgent("coder")[0]?.messages.length ?? 0) > 0);
      const coder = h.sortie.byAgent("coder")[0]!;
      // Quiet for hours with a live heartbeat: never restarted.
      h.clock.offset += 6 * 60 * 60_000;
      await h.pass(3);
      expect(coder.stopped).toBe(false);
      expect(h.sortie.byAgent("coder")).toHaveLength(1);
      // The VM is confirmed lost (Sortie no longer has the session): retry on a timer, fresh session, same target.
      h.sortie.sessions.delete(coder.id);
      await h.pass(2);
      let state = await stateOf(h, taskId);
      expect(state.plan.steps["implementation"]!.status).toBe("retry_wait");
      expect(ownerHold(state)).toBeNull();
      h.clock.offset += 60 * 60_000;
      await released(h);
      await h.pass(2);
      const replacement = h.sortie.byAgent("coder").at(-1)!;
      expect(replacement.id).not.toBe(coder.id);
      expect(replacement.payload.workBranch).toBe(coder.branch);
      expect(replacement.payload.expectedHead).toBe(SHA);
      state = await stateOf(h, taskId);
      expect(Object.values(state.tasks).filter((task) => task.dispatch.stepId === "implementation" && task.status === "running")).toHaveLength(1);
    } finally { await h.close(); }
  });

  test("an old attempt cannot settle the step, and a still-live old writer is stopped before a new writer starts", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, normal((agent) => agent === "coder" ? null : undefined as never), async () => h.sortie.byAgent("coder").length > 0);
      const old = h.sortie.byAgent("coder")[0]!;
      // The runtime reports a retriable failure for the turn while the session itself still shows as running.
      old.status = "waiting"; // Turn over, VM kept: Sortie shows it idle, not ended.
      old.handoff = handoff({ agent: "coder", outcome: "rate_limited", structured: null });
      old.seq++;
      old.events.push({ seq: old.seq, type: "turn_completed", data: { handoff: { ...old.handoff, error: { code: "rate_limited", message: "429" } } as never } });
      await h.pass(2);
      expect((await stateOf(h, taskId)).plan.steps["implementation"]!.status).toBe("retry_wait");
      h.clock.offset += 60 * 60_000;
      // Make the retry start a fresh session: the old one is gone from the step's resume path but still live.
      const raw = await h.pool.query("SELECT state FROM sortie_coordinator.features");
      const state = raw.rows[0].state as FeatureState;
      state.plan.steps["implementation"]!.fresh = true;
      await h.pool.query("UPDATE sortie_coordinator.features SET state = $1::jsonb", [JSON.stringify(state)]);
      await released(h);
      await h.pass(2);
      expect(old.stopped).toBe(true);
      expect(h.sortie.byAgent("coder")).toHaveLength(1); // Not started while the old writer might still write.
      old.status = "stopped";
      await released(h);
      await h.pass(2);
      expect(h.sortie.byAgent("coder")).toHaveLength(2);
      // A late result of the old attempt changes nothing.
      const before = (await stateOf(h, taskId)).version;
      h.sortie.finish(old.id, handoff({ agent: "coder", headSha: NEXT, pushed: true, branch: old.branch, pullRequest: PR, structured: { status: "done", summary: "late", testsRun: [], followUps: [] } }));
      await h.pass(2);
      const after = await stateOf(h, taskId);
      expect(after.candidate).toBeNull();
      expect(after.version).toBeGreaterThanOrEqual(before);
      expect(after.plan.steps["implementation"]!.sha).toBeNull();
    } finally { await h.close(); }
  });

  test("an owner-named existing PR becomes the target: same branch and PR, compare-and-swap on its head, no second PR", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, normal((agent) => agent === "coder" ? null : undefined as never), async () => h.sortie.byAgent("coder").length > 0);
      const existing = `https://github.com/${REPO}/pull/12`;
      h.github.set(existing, { headSha: NEXT, headRef: "feature/settings" });
      h.sortie.state.remoteHeads.set("feature/settings", NEXT);
      // GitHub's fake resolves PRs from coder handoffs; make #12 resolvable as an open same-repository PR.
      (h.github.port as { pullRequest: typeof h.github.port.pullRequest }).pullRequest = ((original) => (ref: Parameters<typeof original>[0]) => ref.pullRequestUrl === existing
        ? Effect.succeed({ repository: REPO, number: 12, url: existing, state: "open" as const, merged: false, headSha: NEXT, headRef: "feature/settings", headRepository: REPO })
        : original(ref))(h.github.port.pullRequest);
      const reply = await h.run(h.engine.converse(taskId, "t1", `continue ${existing}`));
      expect(reply.outcome).toBe("target_selected");
      await h.pass(2);
      const writer = h.sortie.byAgent("coder").at(-1)!;
      expect(writer.payload.workBranch).toBe("feature/settings");
      expect(writer.payload.expectedHead).toBe(NEXT);
      expect(writer.status).toBe("running");
      // Someone pushes to the branch outside Board: the next attempt's compare-and-swap refuses, and Board continues
      // from the real head instead of overwriting it.
      const MOVED = "d".repeat(40);
      h.sortie.state.remoteHeads.set("feature/settings", MOVED);
      (h.github.port as { pullRequest: typeof h.github.port.pullRequest }).pullRequest = ((original) => (ref: Parameters<typeof original>[0]) => ref.pullRequestUrl === existing
        ? Effect.succeed({ repository: REPO, number: 12, url: existing, state: "open" as const, merged: false, headSha: MOVED, headRef: "feature/settings", headRepository: REPO })
        : original(ref))(h.github.port.pullRequest);
      h.sortie.finish(writer.id, handoff({ agent: "coder", outcome: "failed", structured: null }));
      // Force the retry onto a fresh session (as after a lost VM), which checks the head.
      await h.pass(1);
      const failed = await stateOf(h, taskId);
      expect(failed.plan.steps["implementation"]!.status).toBe("retry_wait");
      const raw = await h.pool.query("SELECT state FROM sortie_coordinator.features");
      const stored = raw.rows[0].state as FeatureState;
      stored.plan.steps["implementation"]!.fresh = true;
      await h.pool.query("UPDATE sortie_coordinator.features SET state = $1::jsonb", [JSON.stringify(stored)]);
      writer.status = "stopped";
      h.clock.offset += 60 * 60_000;
      await released(h);
      await h.pass(2);
      const refused = h.sortie.byAgent("coder").at(-1)!;
      expect(refused.payload.expectedHead).toBe(NEXT);
      expect(refused.status).toBe("failed"); // The runtime refused to start on a moved head.
      await h.pass(2);
      let state = await stateOf(h, taskId);
      expect(state.workTarget.headSha).toBe(MOVED);
      expect((await replies(h, taskId)).some((text) => text.includes("moved outside Board"))).toBe(true);
      h.clock.offset += 60 * 60_000;
      await released(h);
      await h.pass(2);
      const continued = h.sortie.byAgent("coder").at(-1)!;
      expect(continued.payload.workBranch).toBe("feature/settings");
      expect(continued.payload.expectedHead).toBe(MOVED);
      expect(continued.status).toBe("running");
      state = await stateOf(h, taskId);
      expect(state.workTarget).toMatchObject({ pullRequestUrl: existing, mode: "existing", authorizedBy: "owner" });
      // Never a session branch beside the target.
      expect(h.sortie.byAgent("coder").slice(1).every((session) => session.payload.workBranch === "feature/settings")).toBe(true);
    } finally { await h.close(); }
  });

  test("without the runtime's work_target capability a continuing writer fails closed instead of opening a second branch", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      h.sortie.state.capabilities = h.sortie.state.capabilities.filter((capability) => capability !== "work_target");
      await drive(h, normal((agent, _step, session) => agent === "coder"
        ? handoff({ agent, headSha: SHA, pushed: true, branch: session.branch, pullRequest: PR, structured: { status: "partial", summary: "half", testsRun: [], followUps: ["more"] } })
        : undefined as never), async () => (h.sortie.byAgent("coder")[0]?.messages.length ?? 0) > 0);
      const first = h.sortie.byAgent("coder")[0]!;
      expect(first.payload.workBranch).toBeUndefined();
      h.sortie.sessions.delete(first.id); // The session is gone: continuing would need a new session on its branch.
      await h.pass(2);
      h.clock.offset += 60 * 60_000;
      await released(h);
      await h.pass(3);
      const state = await stateOf(h, taskId);
      // No new writer session was started on a fresh branch (the lost one was the only one).
      expect(h.sortie.byAgent("coder")).toHaveLength(0);
      expect(state.plan.steps["implementation"]!.hold).toMatchObject({ responsibility: "operator", kind: "unsupported_target" });
      expect(ownerHold(state)).toBeNull();
    } finally { await h.close(); }
  });

  test("without the runtime's branch lease a writer is not started at all: fail closed, for the operator", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      h.sortie.state.capabilities = h.sortie.state.capabilities.filter((capability) => capability !== "branch_lease");
      await drive(h, normal(() => undefined as never), async () => (await stateOf(h, taskId)).plan.steps["implementation"]?.status === "held");
      const state = await stateOf(h, taskId);
      expect(h.sortie.byAgent("coder")).toHaveLength(0);
      expect(state.plan.steps["implementation"]!.hold).toMatchObject({ responsibility: "operator", kind: "unsupported_target" });
      expect((await h.run(h.engine.converse(taskId, "s1", "status"))).reply).toContain("Sortie failed");
      expect(ownerHold(state)).toBeNull();
    } finally { await h.close(); }
  });

  test("the running turn's actual model shows before the turn completes; a report without an executed model stays unknown", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await h.pass(2);
      const alex = h.sortie.byAgent("alex")[0]! as unknown as { turnModels: unknown; handoff: unknown };
      alex.turnModels = { requested: "opus", reported: "claude-opus-4-1", executed: [] };
      await h.pass();
      const reported = (await h.run(h.engine.converse(taskId, "s1", "status"))).reply;
      expect(reported).toContain("model: unknown (requested opus; reported claude-opus-4-1)");
      alex.turnModels = { requested: "opus", reported: "claude-opus-4-1", executed: ["claude-sonnet-4-5-20250929"] };
      await h.pass();
      expect(alex.handoff).toBeNull();
      expect((await h.run(h.engine.converse(taskId, "s2", "status"))).reply).toContain("model: claude-sonnet-4-5-20250929 (requested opus; reported claude-opus-4-1)");
    } finally { await h.close(); }
  });

  test("a reviewer whose runner had another commit checked out does not approve, even when it names the pinned SHA", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      const WRONG = "e".repeat(40);
      await drive(h, normal((agent, step) => {
        if (agent === "coder") return handoff({ agent, headSha: SHA, pushed: true, pullRequest: PR, structured: { status: "done", summary: "built", testsRun: ["bun test"] } });
        if (step === "gate-felix") return { ...handoff({ agent: "felix-review", structured: { verdict: "approve", headSha: SHA, summary: "fine", evidence: ["ran it"], coverage: [] } }), inspected: { startHead: WRONG, head: WRONG } } as never;
        return undefined as never;
      }), async () => {
        const felix = (await stateOf(h, taskId)).plan.steps["gate-felix"];
        return felix !== undefined && (felix.counters.reviewReruns > 0 || felix.status === "held");
      });
      const state = await stateOf(h, taskId);
      expect(state.plan.steps["gate-felix"]!.approvedSha ?? null).toBeNull();
      expect(state.status).not.toBe("reviewed_pr");
      // Every reviewer was started pinned to the candidate commit.
      expect(h.sortie.byAgent("felix-review").every((session) => session.payload.inspectHead === SHA)).toBe(true);
    } finally { await h.close(); }
  });

  test("the kill switch drains: no new feature and no new session start, running ones finish, status and cancel still answer", async () => {
    const h = await makeHarness({ config: { dispatch: "drain" } });
    try {
      const taskId = await newTask(h);
      await h.pass(3);
      expect(h.sortie.byAgent("alex")).toHaveLength(0);
      expect(await h.pool.query("SELECT count(*)::int AS n FROM sortie_coordinator.features").then((result) => result.rows[0].n)).toBe(0);
      expect((await replies(h, taskId)).join("\n")).toContain("draining");
      const pendingStatus = (await h.run(h.engine.converse(taskId, "pending-drain-status", "status"))).reply;
      expect(pendingStatus).toContain("dispatch is paused (drain)");
      expect(pendingStatus).not.toContain("next pass");
    } finally { await h.close(); }
    // A feature already running when the switch is turned on: its session finishes and reports; the next step waits.
    const live = await makeHarness();
    try {
      const taskId = await newTask(live);
      await live.pass(2);
      const alex = live.sortie.byAgent("alex")[0]!;
      const drained = makeEngine({ config: { ...live.config, dispatch: "drain" }, store: live.store, links: live.links, board: live.team, sortie: live.sortie.port, slack: null, github: live.github.port, now: () => Date.now() + live.clock.offset });
      live.sortie.finish(alex.id, handoff({ agent: "alex", structured: { status: "proposed", summary: "brief", specRevision: "2", repository: null, tasks: [], blockers: [], candidate: null } }));
      for (let index = 0; index < 4; index++) await live.run(drained.pass("drained"));
      expect((await stateOf(live, taskId)).plan.steps["brief"]!.status).toBe("done");
      const created = live.sortie.sessions.size;
      for (let index = 0; index < 4; index++) await live.run(drained.pass("drained"));
      expect(live.sortie.sessions.size).toBe(created);
      const pending = await live.pool.query("SELECT count(*)::int AS n FROM sortie_coordinator.outbox WHERE payload->>'type' = 'Dispatch' AND completed_at IS NULL");
      expect(pending.rows[0].n).toBeGreaterThan(0);
      const status = (await live.run(drained.converse(taskId, "s1", "status"))).reply;
      expect(status).toContain("Dispatch is paused (drain)");
      // Turned back on a day later: the queued dispatch runs; nothing was dropped. Drain deferrals never reached Sortie,
      // so they are not counted as tries and the day-old dispatch is not blocked as idempotency_unconfirmed.
      const attempts = await live.pool.query("SELECT max(attempts)::int AS n FROM sortie_coordinator.outbox WHERE payload->>'type' = 'Dispatch' AND completed_at IS NULL");
      expect(attempts.rows[0].n).toBe(0);
      live.clock.offset += 24 * 60 * 60_000;
      await released(live);
      await live.pass(3);
      expect(live.sortie.sessions.size).toBeGreaterThan(created);
      expect(JSON.stringify((await stateOf(live, taskId)).blocker ?? null)).not.toContain("idempotency");
    } finally { await live.close(); }
  });

  test("a pending retry timer survives a restart of the bridge, and the retry is not duplicated", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await h.pass(2);
      const alex = h.sortie.byAgent("alex")[0]!;
      h.sortie.sessions.delete(alex.id);
      await h.pass(2);
      expect((await stateOf(h, taskId)).plan.steps["brief"]!.status).toBe("retry_wait");
      const timer = await h.pool.query("SELECT available_at > now() AS later FROM sortie_coordinator.outbox WHERE payload->>'type' = 'Wake' AND completed_at IS NULL");
      expect(timer.rows).toEqual([{ later: true }]);
      // A new process: nothing in memory, only the database.
      const restarted = makeEngine({ config: h.config, store: h.store, links: h.links, board: h.team, sortie: h.sortie.port, slack: null, github: h.github.port, now: () => Date.now() + h.clock.offset });
      h.clock.offset += 60 * 60_000;
      await released(h);
      await h.run(restarted.pass("restarted"));
      await h.run(restarted.pass("restarted"));
      await h.pass(2);
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
      expect((await stateOf(h, taskId)).plan.steps["brief"]!.attempt).toBe(2);
    } finally { await h.close(); }
  });

  test("models are reported truthfully: unknown until observed, then the executed model beside the requested one", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await h.pass(2);
      expect((await h.run(h.engine.converse(taskId, "s1", "status"))).reply).toContain("model: unknown");
      const alex = h.sortie.byAgent("alex")[0]!;
      (alex as unknown as { models: unknown }).models = { requested: "opus", reported: "claude-opus-4-1", executed: ["claude-opus-4-1-20250805"] };
      await h.pass();
      expect((await h.run(h.engine.converse(taskId, "s2", "status"))).reply).toContain("model: claude-opus-4-1-20250805 (requested opus; reported claude-opus-4-1)");
    } finally { await h.close(); }
  });

  test("a push without a confirmed pull request never claims one", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, normal((agent, _step, session) => agent === "coder"
        ? handoff({ agent, headSha: SHA, pushed: true, branch: session.branch, pullRequest: null, structured: { status: "done", summary: "built", testsRun: [], followUps: [] } })
        : undefined as never), async () => h.sortie.byAgent("coder")[0]?.handoff !== null && h.sortie.byAgent("coder")[0]?.handoff !== undefined, 12);
      // The runtime has not opened the PR: Board waits (bounded) rather than settle, and claims none.
      await h.pass(2);
      let state = await stateOf(h, taskId);
      expect(state.candidate).toBeNull();
      expect((await h.run(h.engine.converse(taskId, "s1", "status"))).reply).toContain("PR: none confirmed yet");
      h.clock.offset += 15 * 60_000;
      await h.pass(2);
      state = await stateOf(h, taskId);
      expect(state.candidate).toBeNull();
      expect(state.workTarget.headSha).toBe(SHA);
      expect(h.sortie.byAgent("coder")[0]!.messages.at(-1)?.text).toContain("no pushed commit and pull request were observed");
      expect((await replies(h, taskId)).some((text) => /PR #?\d* (?:opened|created)/i.test(text))).toBe(false);
    } finally { await h.close(); }
  });
});

suite("status on Board and Slack", () => {
  const slackFake = () => {
    const posts: { ts: string; text: string }[] = [];
    const updates: { ts: string; text: string }[] = [];
    const control = { fail: null as SlackPostFailed | null };
    const status: SlackStatus = {
      post: (_thread, text) => Effect.suspend(() => {
        if (control.fail !== null) return Effect.fail(control.fail);
        const ts = `ts.${posts.length + 1}`;
        posts.push({ ts, text });
        return Effect.succeed(ts);
      }),
      update: (_thread, ts, text) => Effect.suspend(() => {
        if (control.fail !== null) return Effect.fail(control.fail);
        updates.push({ ts, text });
        return Effect.void;
      }),
    };
    return { posts, updates, control, status };
  };
  const slackTask = async (h: Harness, text = "Add export") => {
    const created = await h.team.as("slack").tasks.create("features", { text, labels: { source: "slack", repo: REPO }, noSync: true });
    await h.run(h.links.recordIntake({ taskId: created.task.id, owner: h.config.ownerActor, request: text, repository: REPO, slack: THREAD }));
    return created.task.id;
  };

  test("a running turn updates pinned model status without a stage transition or owner status query", async () => {
    const slack = slackFake();
    const h = await makeHarness({ slackStatus: slack.status, slack: () => Effect.void });
    try {
      const taskId = await slackTask(h);
      await h.pass(2);
      const alex = h.sortie.byAgent("alex")[0]!;
      const before = (await stateOf(h, taskId)).version;
      (alex as unknown as { models: unknown }).models = { requested: "opus", reported: "opus", executed: ["claude-opus-observed"] };
      h.clock.offset += 60_000;
      await h.pass(2);
      expect((await stateOf(h, taskId)).version).toBe(before);
      const messages = (await h.team.thread(taskId, { limit: 100 })).replies.filter((reply) => reply.text.startsWith("Status:"));
      expect(messages).toHaveLength(1);
      expect(messages[0]!.text).toContain("model: claude-opus-observed");
      expect(slack.posts).toHaveLength(1);
      expect(slack.updates.at(-1)!.text).toBe(messages[0]!.text);
    } finally { await h.close(); }
  });

  test("one pinned status per surface is posted on start and edited in place on every transition, consistently", async () => {
    const slack = slackFake();
    const h = await makeHarness({ slackStatus: slack.status, slack: () => Effect.void });
    try {
      const taskId = await slackTask(h);
      await h.pass(2);
      expect(slack.posts).toHaveLength(1);
      expect(slack.posts[0]!.text).toContain("alex (brief, plan): ");
      const boardStatus = async () => (await h.team.thread(taskId, { limit: 100 })).replies.filter((reply) => reply.text.startsWith("Status:"));
      expect(await boardStatus()).toHaveLength(1);
      h.clock.offset += 60_000;
      h.sortie.finish(h.sortie.byAgent("alex")[0]!.id, normal()("alex", "brief", { id: "", branch: "" })!);
      await h.pass(2);
      h.clock.offset += 60_000;
      await h.pass(2);
      // Still one status message on each surface; both were edited to the same, current text.
      expect(slack.posts).toHaveLength(1);
      expect(slack.updates.length).toBeGreaterThan(0);
      const board = await boardStatus();
      expect(board).toHaveLength(1);
      expect(board[0]!.text).toContain("planner (research-planner, read)");
      expect(slack.updates.at(-1)!.text).toBe(board[0]!.text);
    } finally { await h.close(); }
  });

  test("a failing Slack status never holds Board's status or the workflow", async () => {
    const slack = slackFake();
    const h = await makeHarness({ slackStatus: slack.status, slack: () => Effect.void });
    try {
      slack.control.fail = new SlackPostFailed({ code: "channel_not_found" });
      const taskId = await slackTask(h);
      await h.pass(2);
      h.sortie.finish(h.sortie.byAgent("alex")[0]!.id, normal()("alex", "brief", { id: "", branch: "" })!);
      await h.pass(3);
      expect(h.sortie.byAgent("planner-research")).toHaveLength(1);
      const board = (await h.team.thread(taskId, { limit: 100 })).replies.filter((reply) => reply.text.startsWith("Status:"));
      expect(board).toHaveLength(1);
      const recorded = await h.pool.query("SELECT channel, last_error FROM sortie_board.status_messages WHERE channel = 'slack'");
      expect(recorded.rows[0]).toMatchObject({ channel: "slack", last_error: "channel_not_found" });
    } finally { await h.close(); }
  });

  test("secrets in agent or runtime text are never published, in notes or in status", async () => {
    const h = await makeHarness();
    try {
      const taskId = await newTask(h);
      await drive(h, normal((agent) => agent === "coder"
        ? handoff({ agent, outcome: "failed", summary: "auth failed with ghp_abcdefghijklmnopqrstuvwxyz0123456789", structured: null })
        : undefined as never), async () => (await stateOf(h, taskId)).plan.steps["implementation"]?.status === "retry_wait");
      // Exhaust to an operator hold whose reason quotes the runtime's text.
      const raw = await h.pool.query("SELECT state FROM sortie_coordinator.features");
      const state = raw.rows[0].state as FeatureState;
      expect(planSteps(state).length).toBeGreaterThan(0);
      const all = [...await replies(h, taskId), (await h.run(h.engine.converse(taskId, "s1", "status"))).reply].join("\n");
      expect(all).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    } finally { await h.close(); }
  });
});

suite("legacy features", () => {
  test("a fixed-pipeline feature held on a free-text blocker is shown as re-evaluating, released from 'needs input', and re-asked only when enabled, with its request unchanged", async () => {
    const h = await makeHarness({ config: { reevaluateLegacy: false } });
    try {
      const taskId = await newTask(h, "Add a bell icon");
      await h.pass(2);
      const id = featureIdFor(taskId);
      const session = h.sortie.byAgent("alex")[0]!;
      // Rewrite the stored row as the fixed-pipeline coordinator left it: v1 schema, blocked at implementation.
      const dispatchId = `${id}:3:implementation:coder`;
      const v1 = {
        id, owner: h.config.ownerActor, repository: REPO, request: "Add a bell icon", version: 9, generation: 3, specRevision: "1",
        status: "blocked", stage: "implementation", repairRounds: 0, maxRepairRounds: 3, candidate: null, blocker: "The coder needs a reviewer before it can finish",
        tasks: { [dispatchId]: { dispatch: { id: dispatchId, agent: "coder", stage: "implementation", featureId: id, generation: 3, repository: REPO, request: "Add a bell icon", specRevision: "1", candidate: null, context: [] }, status: "completed", sessionId: session.id, result: { status: "blocked", summary: "needs a reviewer", structured: { status: "blocked", summary: "needs a reviewer" } } } },
        active: [dispatchId], ownerEvents: [], replies: [],
      };
      await h.pool.query("UPDATE sortie_coordinator.features SET version = 9, status = 'blocked', state = $2::jsonb WHERE id = $1", [id, JSON.stringify(v1)]);
      await h.pool.query("INSERT INTO sortie_coordinator.dispatches (id, feature_id, request, session_id) VALUES ($1, $2, $3::jsonb, $4)", [dispatchId, id, JSON.stringify(v1.tasks[dispatchId]!.dispatch), session.id]);
      await h.pass(2);
      const state = await stateOf(h, taskId);
      expect(state.schema).toBe(2);
      expect(ownerHold(state)).toBeNull();
      // Nothing re-evaluates it while the switch is off: the status says that nothing is running, never "working".
      const status = (await h.run(h.engine.converse(taskId, "s1", "status"))).reply;
      expect(status).toContain("BOARD_LEGACY_REEVALUATION=off");
      expect(status).toContain("nothing is running");
      expect(status).not.toContain("Status: working");
      expect(status).not.toContain("waiting on you");
      expect(await taskState(h, taskId)).not.toBe("blocked");
      expect(state.request).toBe("Add a bell icon");
      expect(session.messages).toHaveLength(0);
    } finally { await h.close(); }
  });
});
