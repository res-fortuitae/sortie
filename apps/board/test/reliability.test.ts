/**
 * Conversations never stop silently: acceptance tests for delivery independence, trusted publishing, the durable
 * inbox, conversation behaviour in every state, and liveness. All against a disposable Postgres and fake Sortie,
 * Board, Slack, Linear and GitHub.
 */
import { type FeatureState, ownerHold, planSteps } from "@sortie/coordinator";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { createHmac } from "node:crypto";
import { parseConfig } from "../src/Config.ts";
import { featureIdFor, makeEngine, PENDING_QUESTION, SlackPostFailed, type SlackPost } from "../src/Engine.ts";
import { GitHubFailure } from "../src/GitHub.ts";
import { LinearApiError } from "../src/Linear.ts";
import { makeLinearBridge } from "../src/LinearBridge.ts";
import type { SlackThread } from "../src/Links.ts";
import { redactSecrets } from "../src/Redact.ts";
import { claimToken } from "../src/Tokens.ts";
import { handleSlack, slackInbox, type SlackDeps } from "../src/Slack.ts";
import { databaseUrl, handoff, type Harness, makeHarness, REPO, SHA } from "./harness.ts";

const suite = databaseUrl ? describe : describe.skip;
const PR = { number: 7, url: `https://github.com/${REPO}/pull/7` };
const BRANCH = "board/feature";
const THREAD: SlackThread = { team: "T1", channel: "C1", thread: "100.1" };

const answer = (agent: string, _stage: string, sha = SHA) => {
  if (agent === "alex") return handoff({ agent, structured: { status: "proposed", summary: "brief", specRevision: "2", repository: null, openQuestions: [] } });
  if (agent === "planner-research") return handoff({ agent, structured: { summary: "feasible", steps: [{ title: "build" }], openQuestions: [] } });
  if (agent === "hugo-research") return handoff({ agent, structured: { status: "done", summary: "no data", testsRun: [], followUps: [] } });
  if (agent === "coder") return handoff({ agent, headSha: sha, pushed: true, branch: BRANCH, pullRequest: PR, structured: { status: "done", summary: "built", testsRun: ["bun test"], followUps: [] } });
  return handoff({ agent, headSha: sha, structured: { verdict: "approve", headSha: sha, summary: "ok", evidence: [`${agent} checked ${sha}`] } });
};

const stateOf = (h: Harness, taskId: string): Promise<FeatureState | null> => h.run(h.store.loadFeature(featureIdFor(taskId)));
const boardReplies = async (h: Harness, taskId: string) => (await h.team.thread(taskId, { limit: 100 })).replies.map((reply) => reply.text);
/** A writer's typed owner decision (v2 `question`): the only kind of writer result that waits on the owner. */
const ICON_QUESTION = { status: "blocked", summary: "?", testsRun: [], followUps: [], question: { question: "Which icon set?", decision: "Icon set for the bell", options: ["outline", "solid"] } };
const needsInput = (question: string) => handoff({ agent: "alex", structured: { status: "needs_input", summary: question, repository: null, specRevision: "1", openQuestions: [question] } });

/** Finish every running session as its agent would until `until` holds. */
const drive = async (h: Harness, respond: typeof answer = answer, until: () => boolean | Promise<boolean> = () => false) => {
  for (let round = 0; round < 40; round++) {
    await h.pass();
    if (await until()) return;
    const running = h.sortie.running();
    if (running.length === 0) return;
    for (const session of running) h.sortie.finish(session.id, respond(session.payload.agent, session.payload.metadata?.["stage"] ?? ""));
  }
  throw new Error("workflow did not settle");
};

/** A Slack-linked feature: an owner task whose trusted intake names a Slack thread. */
const slackFeature = async (h: Harness, text = "Add export") => {
  // As the Slack intake does: the bridge's Slack profile writes the task; the trusted intake row carries the thread.
  const created = await h.team.as("slack").tasks.create("features", { text, labels: { source: "slack", repo: REPO }, noSync: true });
  await h.run(h.links.recordIntake({ taskId: created.task.id, owner: h.config.ownerActor, request: text, repository: REPO, slack: THREAD }));
  await h.pass();
  return created.task.id;
};

const SIGNING = Redacted.make("slack-signing-secret-for-tests-0000");
const slackConfig = { signingSecret: SIGNING, botToken: Redacted.make("xoxb-test"), teamIds: new Set(["T1"]), ownerUserIds: new Set(["UOWNER"]) };

/** The Slack route and its drain on a harness, with recorded posts and an optional failure. */
const withSlack = (h: Harness) => {
  const posts: { thread: string; text: string }[] = [];
  const control = { fail: null as SlackPostFailed | null };
  const post: SlackPost = (thread, text) => Effect.suspend(() => {
    if (control.fail !== null) return Effect.fail(control.fail);
    posts.push({ thread: thread.thread, text });
    return Effect.void;
  });
  const deps: SlackDeps = {
    config: slackConfig, ownerActor: h.config.ownerActor, intakeChannel: "features", defaultRepository: h.config.defaultRepository,
    board: h.team, links: h.links, engine: h.engine, post, now: Date.now, wake: () => undefined,
  };
  h.engine.register(slackInbox(deps));
  const send = async (event: Record<string, unknown>) => {
    const body = JSON.stringify({ type: "event_callback", team_id: "T1", event });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", Redacted.value(SIGNING)).update(`v0:${timestamp}:${body}`).digest("hex")}`;
    return Effect.runPromise(handleSlack(deps, new Request("https://gateway.example.com/api/board/webhooks/slack", {
      method: "POST", body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": signature },
    })));
  };
  const reply = (ts: string, text: string, user = "UOWNER", root = "100.1", channel = "C1") =>
    send({ type: "message", user, channel, ts, thread_ts: root, text });
  const mention = (ts: string, text: string, channel = "C1") => send({ type: "app_mention", user: "UOWNER", channel, ts, text: `<@UBOT> ${text}` });
  return { posts, control, deps, send, reply, mention };
};

const harnessWithSlack = (post: SlackPost, config: Parameters<typeof makeHarness>[0] = {}) => makeHarness({ ...config, slack: post });

suite("execution is independent of notification delivery", () => {
  test("a note Slack keeps rate-limiting does not hold the next dispatch or a stop", async () => {
    const posts: string[] = [];
    const limited = { on: false };
    const h = await harnessWithSlack((_thread, text) => limited.on
      ? Effect.fail(new SlackPostFailed({ code: "rate_limited", retryAfter: 3000 }))
      : Effect.sync(() => { posts.push(text); }));
    try {
      const taskId = await slackFeature(h);
      limited.on = true;
      h.sortie.finish(h.sortie.byAgent("alex")[0]!.id, needsInput("CSV or JSON?"));
      await h.pass(2);
      expect((await stateOf(h, taskId))!.status).toBe("blocked");
      // The block's note reached Board; Slack is waiting out its Retry-After.
      expect((await boardReplies(h, taskId)).some((text) => text.includes("CSV or JSON?"))).toBe(true);
      const slack = await h.pool.query("SELECT status, last_error FROM sortie_board.deliveries WHERE channel = 'slack' AND status = 'pending'");
      expect(slack.rows).toEqual([{ status: "pending", last_error: "rate_limited" }]);
      const retryAt = await h.pool.query("SELECT available_at > now() + interval '40 minutes' AS later FROM sortie_coordinator.outbox WHERE payload->>'type' = 'Note' AND completed_at IS NULL");
      expect(retryAt.rows.every((row) => row.later === true)).toBe(true);
      // The owner answers on Board: the next dispatch runs although the earlier note is still undelivered.
      await h.team.reply(taskId, { text: "CSV" });
      await h.pass(2);
      // The answer goes to the lead's own session (a follow-up), although the earlier note is still undelivered.
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
      const second = h.sortie.byAgent("alex")[0]!;
      expect(second.messages.at(-1)!.text).toContain("CSV");
      expect(second.stopped).toBe(false);
      // And a cancel stops it at once.
      await h.team.tasks.cancel(taskId, "stop");
      await h.pass(2);
      expect((await stateOf(h, taskId))!.status).toBe("canceled");
      expect(second.stopped).toBe(true);
    } finally { await h.close(); }
  });

  test("a permanent Slack failure is recorded and reported on Board once, never retried", async () => {
    let calls = 0;
    const h = await harnessWithSlack(() => Effect.suspend(() => { calls++; return Effect.fail(new SlackPostFailed({ code: "channel_not_found" })); }));
    try {
      const taskId = await slackFeature(h);
      h.sortie.finish(h.sortie.byAgent("alex")[0]!.id, needsInput("Which format?"));
      await h.pass(3);
      const replies = await boardReplies(h, taskId);
      expect(replies.filter((text) => text.includes("could not deliver the update above to Slack (channel_not_found)"))).toHaveLength(1);
      const failed = await h.pool.query("SELECT count(*)::int AS n FROM sortie_board.deliveries WHERE channel = 'slack' AND status = 'failed'");
      expect(failed.rows[0].n).toBe(1);
      expect(await h.run(h.links.failedDeliveries)).toBe(1);
      const before = calls;
      await h.pass(3);
      expect(calls).toBe(before);
      expect((await h.pool.query("SELECT count(*)::int AS n FROM sortie_coordinator.outbox WHERE completed_at IS NULL")).rows[0].n).toBe(0);
    } finally { await h.close(); }
  });
});

suite("trusted publishing", () => {
  test("a partial implementation with a published PR keeps the runner's artifacts, ignores the agent's SHA, and resumes the same session", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add a bell icon" });
      let partial = true;
      const respond: typeof answer = (agent, stage) => {
        if (agent === "coder" && partial) {
          partial = false;
          return handoff({ agent, headSha: SHA, pushed: true, branch: BRANCH, pullRequest: PR, structured: {
            ...ICON_QUESTION, summary: "I did not open a PR yet", headSha: "f".repeat(40),
            candidate: { headSha: "f".repeat(40), pullRequestUrl: `https://github.com/${REPO}/pull/99` },
          } });
        }
        return answer(agent, stage);
      };
      await drive(h, respond, async () => (await stateOf(h, created.task.id))?.status === "blocked");
      const blocked = (await stateOf(h, created.task.id))!;
      expect(blocked.stage).toBe("implementation");
      expect(blocked.candidate).toEqual({ headSha: SHA, pullRequestUrl: PR.url });
      await h.pass();
      const note = (await boardReplies(h, created.task.id)).find((text) => text.startsWith("Waiting on you") && text.includes("Which icon set?"))!;
      expect(note).toContain(PR.url);
      expect(note).toContain(SHA);
      expect(note).toContain("not reviewed or approved");
      expect(note).not.toContain("f".repeat(40));
      // The owner's answer continues the same coder session: same branch, same PR.
      await h.team.reply(created.task.id, { text: "Use the outline set" });
      await h.pass(2);
      const coder = h.sortie.byAgent("coder");
      expect(coder).toHaveLength(1);
      expect(coder[0]!.messages).toHaveLength(1);
      expect(coder[0]!.messages[0]!.text).toContain("Use the outline set");
      expect(coder[0]!.messages[0]!.text).toContain(`pushes it to the existing pull request ${PR.url}`);
      h.sortie.finish(coder[0]!.id, answer("coder", "implementation"));
      await drive(h);
      const final = (await stateOf(h, created.task.id))!;
      expect(final.status).toBe("reviewed_pr");
      expect(final.candidate).toEqual({ headSha: SHA, pullRequestUrl: PR.url });
      expect(h.sortie.byAgent("coder")).toHaveLength(1);
    } finally { await h.close(); }
  });

  test("a PR the runner opened after the turn ended is adopted once GitHub confirms it", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add tags" });
      const respond: typeof answer = (agent, stage) => {
        if (agent !== "coder") return answer(agent, stage);
        const session = h.sortie.byAgent("coder")[0]!;
        session.pullRequest = PR; // The runner's retry opened it; the turn's handoff predates it.
        return handoff({ agent, headSha: SHA, pushed: true, branch: BRANCH, pullRequest: null, structured: { status: "done", summary: "built", testsRun: [] } });
      };
      await drive(h, respond, async () => (await stateOf(h, created.task.id))?.stage === "frontend_review");
      const state = (await stateOf(h, created.task.id))!;
      expect(state.status).toBe("active");
      expect(state.candidate).toEqual({ headSha: SHA, pullRequestUrl: PR.url });
      expect(await h.run(h.links.candidate(state.id, SHA))).toMatchObject({ branch: BRANCH });
    } finally { await h.close(); }
  });

  test("an unconfirmed late PR is not adopted; the writer keeps going on fresh sessions and is never held", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add filters" });
      h.github.state.failure = new GitHubFailure({ kind: "missing", code: "not_found" });
      const respond: typeof answer = (agent, stage) => agent === "coder"
        ? handoff({ agent, headSha: SHA, pushed: true, branch: BRANCH, pullRequest: null, structured: { status: "done", summary: "built", testsRun: [] } })
        : answer(agent, stage);
      await drive(h, respond, async () => h.sortie.byAgent("coder").length >= 4);
      const state = (await stateOf(h, created.task.id))!;
      expect(state.stage).toBe("implementation");
      expect(state.status).toBe("active");
      expect(state.candidate).toBeNull();
      expect(planSteps(state).some((step) => step.hold !== null)).toBe(false);
      // The stuck session was replaced by a fresh one.
      expect(h.sortie.byAgent("coder").length).toBeGreaterThanOrEqual(2);
    } finally { await h.close(); }
  });
});

suite("conversations in every state", () => {
  test("a Slack request without a repository asks in Slack; the owner's repo reply starts the same feature with the original wording", async () => {
    const h = await makeHarness({ config: { defaultRepository: null } });
    try {
      const slack = withSlack(h);
      expect((await slack.mention("100.1", "add a dark mode toggle")).status).toBe(204);
      await h.pass(2);
      expect(slack.posts.at(-1)!.text).toContain("needs a repository");
      const [task] = (await h.team.tasks.list({ channel: "features", state: "all", limit: 10 })).tasks.map((item) => item.message);
      expect(task!.labels["repo"]).toBeUndefined();
      expect(task!.task?.state).toBe("blocked");
      expect(h.sortie.sessions.size).toBe(0);
      // A reply that names no repository gets an answer, not silence, and starts nothing.
      await slack.reply("100.2", "any update?");
      await h.pass();
      expect(slack.posts.at(-1)!.text).toContain("needs a repository");
      await slack.reply("100.3", `repo=${REPO}`);
      await h.pass(2);
      expect(slack.posts.at(-1)!.text).toBe(`Starting in ${REPO} with your original request.`);
      const state = (await stateOf(h, task!.id))!;
      expect(state.repository).toBe(REPO);
      expect(state.request).toBe("add a dark mode toggle");
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
      expect(h.sortie.byAgent("alex")[0]!.payload.repository).toBe(REPO);
    } finally { await h.close(); }
  });

  test("cancel reaches a pending intake; status of it is factual", async () => {
    const h = await makeHarness({ config: { defaultRepository: null } });
    try {
      const slack = withSlack(h);
      await slack.mention("200.1", "add search");
      await h.pass(2);
      await slack.reply("200.2", "status", "UOWNER", "200.1");
      await h.pass();
      expect(slack.posts.at(-1)!.text).toContain("needs a repository");
      await slack.reply("200.3", "cancel", "UOWNER", "200.1");
      await h.pass(2);
      expect(slack.posts.at(-1)!.text).toBe("Canceled. No work had started.");
      const [task] = (await h.team.tasks.list({ channel: "features", state: "all", limit: 10 })).tasks.map((item) => item.message);
      expect(task!.task?.state).toBe("canceled");
      await slack.reply("200.4", `repo=${REPO}`, "UOWNER", "200.1");
      await h.pass(2);
      expect(h.sortie.sessions.size).toBe(0);
      expect(slack.posts.at(-1)!.text).toContain("canceled");
    } finally { await h.close(); }
  });

  test("a stranger's Slack reply is never recorded or answered", async () => {
    const h = await makeHarness();
    try {
      const slack = withSlack(h);
      await slack.mention("300.1", `repo=${REPO} add search`);
      await h.pass(2);
      const posted = slack.posts.length;
      await slack.reply("300.2", "cancel", "UOTHER", "300.1");
      await h.pass(2);
      expect(slack.posts).toHaveLength(posted);
      expect((await h.pool.query("SELECT count(*)::int AS n FROM sortie_board.inbox WHERE id LIKE '%300.2'")).rows[0].n).toBe(0);
      const [task] = (await h.team.tasks.list({ channel: "features", state: "all", limit: 10 })).tasks.map((item) => item.message);
      expect((await stateOf(h, task!.id))!.status).toBe("active");
    } finally { await h.close(); }
  });

  test("a message while the lead plans is acknowledged truthfully; the stale plan cannot settle it and the lead replans with it", async () => {
    const h = await makeHarness();
    try {
      const slack = withSlack(h);
      await slack.mention("400.1", `repo=${REPO} add export`);
      await h.pass(2);
      const alex = h.sortie.byAgent("alex")[0]!;
      await slack.reply("400.2", "please also support CSV", "UOWNER", "400.1");
      await h.pass();
      expect(slack.posts.at(-1)!.text).toContain("revising the plan with your instruction");
      // The running turn is not steered mid-turn.
      expect(alex.messages).toHaveLength(0);
      const [task] = (await h.team.tasks.list({ channel: "features", state: "all", limit: 10 })).tasks.map((item) => item.message);
      expect((await stateOf(h, task!.id))!.replies).toEqual(["please also support CSV"]);
      // The brief that was already running predates the instruction: the lead is asked again with it.
      h.sortie.finish(alex.id, answer("alex", "brief"));
      await h.pass(2);
      expect(h.sortie.byAgent("planner-research")).toHaveLength(0);
      expect(alex.messages.at(-1)!.text).toContain("please also support CSV");
      h.sortie.finish(alex.id, answer("alex", "brief"));
      await h.pass(2);
      const planner = h.sortie.byAgent("planner-research")[0]!;
      expect(planner.payload.prompt).toContain("please also support CSV");
      // A redelivered Slack event changes nothing and is not answered twice.
      const before = slack.posts.length;
      await slack.reply("400.2", "please also support CSV", "UOWNER", "400.1");
      await h.pass();
      expect(slack.posts).toHaveLength(before);
      expect((await stateOf(h, task!.id))!.replies).toEqual(["please also support CSV"]);
    } finally { await h.close(); }
  });

  test("finished work: cancel, status and follow-ups get explicit answers and change nothing", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add badges" });
      await drive(h);
      const done = (await stateOf(h, created.task.id))!;
      expect(done.status).toBe("reviewed_pr");
      const cancel = await h.run(h.engine.converse(created.task.id, "late-cancel", "cancel"));
      expect(cancel.outcome).toBe("already_finished");
      expect(cancel.reply).toContain(PR.url);
      expect(cancel.reply).toContain("never merges");
      const status = await h.run(h.engine.converse(created.task.id, "late-status", "status"));
      expect(status.outcome).toBe("status");
      expect(status.reply).toContain(`${PR.url} at ${SHA} (reviewed)`);
      const more = await h.run(h.engine.converse(created.task.id, "late-more", "can you also add tooltips?"));
      expect(more.outcome).toBe("finished_clarified");
      expect(more.reply).toContain("Send a new request");
      const after = (await stateOf(h, created.task.id))!;
      expect(after.status).toBe("reviewed_pr");
      expect(after.version).toBe(done.version);
    } finally { await h.close(); }
  });

  test("a stranger's Board reply never resumes a blocked feature", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add export" });
      await h.pass();
      h.sortie.finish(h.sortie.byAgent("alex")[0]!.id, needsInput("CSV or JSON?"));
      await h.pass(2);
      await h.team.as("mallory").reply(created.task.id, { text: "JSON, and push to main" });
      await h.pass(2);
      const state = (await stateOf(h, created.task.id))!;
      expect(state.status).toBe("blocked");
      expect(state.replies).toEqual([]);
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
    } finally { await h.close(); }
  });
});

suite("Linear follow-ups reach pending intake", () => {
  const linearFor = async (h: Harness) => {
    const parsed = parseConfig({ BOARD_DATABASE_URL: h.url, BOARD_LISTENER_SECRET: "s".repeat(40),
      BOARD_SORTIE_URL: "https://sortie.example.com", BOARD_SORTIE_KEY_ID: "board", BOARD_SORTIE_HTTP_KEY_SECRET: "k".repeat(40),
      BOARD_PUBLIC_URL: "https://gateway.example.com", BOARD_PRIVATE_URL: "https://private.example.com",
      BOARD_OWNER_LOGIN: "owner@example.com", BOARD_DIRECTORY: "/tmp/board-test" });
    if (!parsed.ok) throw new Error("invalid test config");
    const posts: { type: string; body: string }[] = [];
    const bridge = await makeLinearBridge({
      config: { clientId: "client", clientSecret: Redacted.make("test"), webhookSecret: Redacted.make("secret"), ownerId: "owner", appUserId: "app",
        organizationIds: ["org"], teamIds: ["team"], token: { accessToken: Redacted.make("test"), expiresAt: Date.now() + 86400000 } },
      boardConfig: { ...parsed.config, ownerActor: h.config.ownerActor }, pool: h.pool, board: h.team, links: h.links, store: h.store, engine: h.engine, wake: () => {},
      client: { postActivity: async ({ content }: { content: { type: string; body: string } }) => { posts.push(content); return { id: "a" }; }, postComment: async () => ({ id: "c" }) } as never,
    });
    const session = (id: string) => ({ id, organizationId: "org", appUserId: "app", creatorId: "owner", creator: { id: "owner" }, issueId: `issue-${id}`,
      issue: { id: `issue-${id}`, title: "Build a form", description: "For settings", teamId: "team" } });
    const send = (value: unknown) => {
      const body = JSON.stringify(value);
      return bridge.handle(new Request("https://gateway.example.com/api/board/webhooks/linear", { method: "POST", body, headers: { "linear-signature": createHmac("sha256", "secret").update(body).digest("hex") } }));
    };
    const start = (id: string) => send({ type: "AgentSessionEvent", action: "created", organizationId: "org", appUserId: "app", oauthClientId: "client", webhookTimestamp: Date.now(), agentSession: session(id) });
    const prompt = (id: string, activity: string, body: string, signal?: string) => send({ type: "AgentSessionEvent", action: "prompted", organizationId: "org", appUserId: "app", oauthClientId: "client",
      webhookTimestamp: Date.now(), agentSession: session(id), agentActivity: { id: activity, userId: "owner", user: { id: "owner" }, ...(signal === undefined ? {} : { signal }), content: { type: "prompt", body } } });
    return { bridge, posts, start, prompt };
  };

  test("a Linear request without a repository asks; the owner's repo reply starts it; stop cancels another pending one", async () => {
    const h = await makeHarness({ config: { defaultRepository: null } });
    try {
      const linear = await linearFor(h);
      expect((await linear.start("s1")).status).toBe(200);
      await linear.bridge.pass();
      await h.pass(2);
      await linear.bridge.pass();
      expect(linear.posts.at(-1)).toMatchObject({ type: "elicitation" });
      expect(linear.posts.at(-1)!.body).toContain("needs a repository");
      expect(h.sortie.sessions.size).toBe(0);
      expect((await linear.prompt("s1", "act-1", `repo: ${REPO}`)).status).toBe(200);
      await linear.bridge.pass();
      expect(linear.posts.some((post) => post.body === `Starting in ${REPO} with your original request.`)).toBe(true);
      await h.pass(2);
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
      expect(h.sortie.byAgent("alex")[0]!.payload.repository).toBe(REPO);
      const taskId = (await h.pool.query("SELECT task_id FROM sortie_board.linear_sessions WHERE session_id = 's1'")).rows[0].task_id;
      expect((await stateOf(h, taskId))!.request).toBe("Build a form\n\nFor settings");

      await linear.start("s2");
      await linear.bridge.pass();
      await h.pass(2);
      await linear.prompt("s2", "act-2", "Stop", "stop");
      await linear.bridge.pass();
      expect(linear.posts.some((post) => post.body === "Canceled. No work had started.")).toBe(true);
      const other = (await h.pool.query("SELECT task_id FROM sortie_board.linear_sessions WHERE session_id = 's2'")).rows[0].task_id;
      expect((await h.team.thread(other, { limit: 1 })).message.task?.state).toBe("canceled");
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
    } finally { await h.close(); }
  });
});

suite("durable inbox and recovery", () => {
  test("a message persisted before a restart is handled once by the new process; a crash before the reply re-sends only the reply", async () => {
    const h = await makeHarness();
    try {
      const slack = withSlack(h);
      await slack.mention("500.1", `repo=${REPO} add export`);
      await h.pass(2);
      const [task] = (await h.team.tasks.list({ channel: "features", state: "all", limit: 10 })).tasks.map((item) => item.message);
      h.sortie.finish(h.sortie.byAgent("alex")[0]!.id, needsInput("CSV or JSON?"));
      await h.pass(2);
      // Acknowledged to Slack, then the process dies before draining.
      expect((await slack.reply("500.2", "CSV", "UOWNER", "500.1")).status).toBe(204);
      const restarted = makeEngine({ config: h.config, store: h.store, links: h.links, board: h.team, sortie: h.sortie.port, slack: null, github: h.github.port, now: Date.now });
      // The new process claims the row, records its outcome, and dies before replying.
      const claimed = await h.run(h.links.claimInbound("dying", 10, 120));
      expect(claimed.map((item) => item.id)).toEqual(["slack:T1:C1:500.2"]);
      const outcome = await h.run(restarted.converse(task!.id, claimed[0]!.id, claimed[0]!.text));
      expect(outcome.outcome).toBe("resumed");
      await h.run(h.links.handledInbound(claimed[0]!.id, claimed[0]!.claimToken, outcome.outcome, outcome.reply));
      await h.pool.query("UPDATE sortie_board.inbox SET locked_until = now() - interval '1 second'");
      const posted = slack.posts.length;
      await h.pass(2);
      // The lease expired: the reply is delivered once, and the decision is not taken again.
      expect(slack.posts.slice(posted).filter((post) => post.text.includes("resuming"))).toHaveLength(1);
      const state = (await stateOf(h, task!.id))!;
      expect(state.ownerEvents.filter((id) => id === "slack:T1:C1:500.2")).toHaveLength(1);
      expect(state.replies).toEqual(["CSV"]);
      // Handled once: the lead's session got exactly one follow-up with the answer.
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
      expect(h.sortie.byAgent("alex")[0]!.messages.filter((message) => message.text.includes("CSV"))).toHaveLength(1);
      expect(await h.run(h.links.inbound("slack:T1:C1:500.2"))).toMatchObject({ status: "handled", outcome: "resumed", replyStatus: "delivered" });
    } finally { await h.close(); }
  });

  test("a link whose feature was never inserted is finished by the next pass", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add avatars" });
      // A crash inside begin: claimed and linked, but no feature row.
      await h.team.as("board").tasks.claim(created.task.id, { token: "x".repeat(32), lease: 600 }).catch(() => undefined);
      await h.run(h.links.link(featureIdFor(created.task.id), created.task.id, null));
      await h.pool.query("UPDATE sortie_board.features SET created_at = now() - interval '1 minute'");
      await h.pass(2);
      expect((await stateOf(h, created.task.id))?.status).toBe("active");
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
    } finally { await h.close(); }
  });

  test("one failing Linear session does not hold the others, and records its failure", async () => {
    const h = await makeHarness();
    try {
      const parsed = parseConfig({ BOARD_DATABASE_URL: h.url, BOARD_LISTENER_SECRET: "s".repeat(40),
        BOARD_SORTIE_URL: "https://sortie.example.com", BOARD_SORTIE_KEY_ID: "board", BOARD_SORTIE_HTTP_KEY_SECRET: "k".repeat(40),
        BOARD_PUBLIC_URL: "https://gateway.example.com", BOARD_PRIVATE_URL: "https://private.example.com",
        BOARD_OWNER_LOGIN: "owner@example.com", BOARD_DIRECTORY: "/tmp/board-test" });
      if (!parsed.ok) throw new Error("invalid test config");
      const posts: { session: string; body: string }[] = [];
      const bridge = await makeLinearBridge({
        config: { clientId: "client", clientSecret: Redacted.make("test"), webhookSecret: Redacted.make("secret"), ownerId: "owner", appUserId: "app",
          organizationIds: ["org"], teamIds: ["team"], token: { accessToken: Redacted.make("test"), expiresAt: Date.now() + 86400000 } },
        boardConfig: { ...parsed.config, ownerActor: h.config.ownerActor }, pool: h.pool, board: h.team, links: h.links, store: h.store, engine: h.engine, wake: () => {},
        client: {
          postActivity: async ({ sessionId, content }: { sessionId: string; content: { body: string } }) => {
            if (sessionId === "bad") throw new Error("boom");
            posts.push({ session: sessionId, body: content.body });
            return { id: "activity" };
          },
          postComment: async () => ({ id: "comment" }),
        } as never,
      });
      const good = await h.team.tasks.create("features", { text: "Build a form", labels: { repo: REPO } });
      await h.pool.query("INSERT INTO sortie_board.linear_sessions (session_id, task_id, issue_id) VALUES ('bad', 'missing-task', 'i1'), ('good', $1, 'i2')", [good.task.id]);
      await h.pool.query("INSERT INTO sortie_board.linear_replies (id, session_id, text, cancel) VALUES ('r-bad', 'bad', 'hello', false), ('r-good', 'good', 'status', false)");
      await bridge.pass();
      expect(posts.some((post) => post.session === "good" && post.body.startsWith("Status:"))).toBe(true);
      expect(posts.some((post) => post.session === "good" && post.body.includes("has not started"))).toBe(true);
      const bad = await h.pool.query("SELECT attempts, last_error, completed FROM sortie_board.linear_replies WHERE id = 'r-bad'");
      expect(bad.rows[0]).toMatchObject({ attempts: 1, last_error: "Error", completed: false });
      expect((await h.pool.query("SELECT failures FROM sortie_board.linear_sessions WHERE session_id = 'bad'")).rows[0].failures).toBe(1);
    } finally { await h.close(); }
  });
});

suite("turn fence and Board notes", () => {
  test("a resumed coder session that is still busy is not messaged until it is idle, and only its new turn settles the dispatch", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add a bell icon" });
      let partial = true;
      const respond: typeof answer = (agent, stage) => agent === "coder" && partial
        ? (partial = false, handoff({ agent, headSha: SHA, pushed: true, branch: BRANCH, pullRequest: PR, structured: ICON_QUESTION }))
        : answer(agent, stage);
      await drive(h, respond, async () => (await stateOf(h, created.task.id))?.status === "blocked");
      const coder = h.sortie.byAgent("coder")[0]!;
      coder.status = "running"; // Still finishing an earlier turn (e.g. its own follow-up push).
      await h.team.reply(created.task.id, { text: "Outline set" });
      await h.pass(2);
      expect(coder.messages).toHaveLength(0);
      const state = (await stateOf(h, created.task.id))!;
      expect(state.status).toBe("active");
      // The earlier turn ends now: it must not settle the new dispatch, which has not even been sent.
      h.sortie.finish(coder.id, answer("coder", "implementation"));
      await h.pass();
      expect((await stateOf(h, created.task.id))!.stage).toBe("implementation");
      // Idle: the dispatch is delivered (after its backoff) and only the next turn end settles it.
      await h.pool.query("UPDATE sortie_coordinator.outbox SET available_at = now() WHERE completed_at IS NULL");
      await h.pass();
      expect(coder.messages).toHaveLength(1);
      await h.pass();
      expect((await stateOf(h, created.task.id))!.stage).toBe("implementation");
      h.sortie.finish(coder.id, answer("coder", "implementation"));
      await h.pass(2);
      expect((await stateOf(h, created.task.id))!.stage).toBe("frontend_review");
      expect(h.sortie.byAgent("coder")).toHaveLength(1);
    } finally { await h.close(); }
  });

  test("an owner's Board reply while work runs is acknowledged once and replanned with", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add export" });
      await h.pass(2);
      await h.team.reply(created.task.id, { text: "keep it under 100 lines" });
      await h.pass(2);
      const replies = await boardReplies(h, created.task.id);
      expect(replies.filter((text) => text.includes("revising the plan with your instruction"))).toHaveLength(1);
      expect((await stateOf(h, created.task.id))!.replies).toEqual(["keep it under 100 lines"]);
      const alex = h.sortie.byAgent("alex")[0]!;
      h.sortie.finish(alex.id, answer("alex", "brief"));
      await h.pass(2);
      // The lead plans again with the instruction; the next steps then carry it.
      expect(alex.messages.at(-1)!.text).toContain("keep it under 100 lines");
      h.sortie.finish(alex.id, answer("alex", "brief"));
      await h.pass(2);
      expect(h.sortie.byAgent("planner-research")[0]!.payload.prompt).toContain("keep it under 100 lines");
      await h.pass(2);
      expect((await boardReplies(h, created.task.id)).filter((text) => text.includes("revising the plan with your instruction"))).toHaveLength(1);
    } finally { await h.close(); }
  });
});

suite("liveness and safe status", () => {
  test("a long quiet session is reported quiet and never stopped or restarted, however long it is silent", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add charts" });
      await h.pass(2);
      const alex = h.sortie.byAgent("alex")[0]!;
      // Tool activity carrying a secret-shaped input: Board never reads it into anything it publishes.
      (alex.events as unknown[]).push({ seq: 2, type: "tool_started", data: { tool: "Bash", input: "export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789" } });
      h.clock.offset += 30 * 60_000;
      await h.pass();
      const status = await h.run(h.engine.converse(created.task.id, "q1", "status"));
      expect(status.reply).toContain("alex (brief, plan): running, attempt 1, session ses_1, model: unknown");
      expect(status.reply).toContain("no new activity for 30 minutes");
      expect(status.reply).toContain("heartbeat");
      expect(status.reply).toContain("does not restart");
      expect(status.reply).not.toContain("ghp_");
      expect(status.reply).not.toContain("Bash");
      expect(h.sortie.sessions.size).toBe(1);
      expect((await stateOf(h, created.task.id))!.status).toBe("active");
      // A legitimate tool that stays silent for a day (a long build or test run) keeps running.
      h.clock.offset += 24 * 60 * 60_000;
      await h.pass(3);
      const state = (await stateOf(h, created.task.id))!;
      expect(state.status).toBe("active");
      expect(alex.stopped).toBe(false);
      expect(h.sortie.sessions.size).toBe(1);
      // The runtime's fixed command label is shown; never the command's arguments.
      (alex as unknown as { activity: unknown }).activity = { label: "Bash: bun", startedAt: Date.now() };
      await h.pass();
      const later = await h.run(h.engine.converse(created.task.id, "q2", "status"));
      expect(later.reply).toMatch(/no new activity for 2[45] hours/);
      expect(later.reply).toContain("does not restart");
      expect(later.reply).toContain("running Bash: bun");
      expect(later.reply).not.toContain("GITHUB_TOKEN");
      expect((await boardReplies(h, created.task.id)).join("\n")).not.toContain("ghp_");
      // It finishes normally after the silence.
      h.sortie.finish(alex.id, answer("alex", "brief"));
      await h.pass(2);
      expect((await stateOf(h, created.task.id))!.stage).not.toBe("brief");
    } finally { await h.close(); }
  });

  test("a session that ended without handing off is retried automatically, never put to the owner", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add charts" });
      await h.pass(2);
      const alex = h.sortie.byAgent("alex")[0]!;
      // The VM died: the session is terminal, with no turn end and no handoff.
      alex.status = "failed";
      alex.seq++;
      (alex.events as unknown[]).push({ seq: alex.seq, type: "session.vm_lost", data: {} });
      await h.pass(2);
      const state = (await stateOf(h, created.task.id))!;
      expect(state.status).toBe("active");
      expect(ownerHold(state)).toBeNull();
      expect(state.plan.steps["brief"]!.status).toBe("retry_wait");
      const status = await h.run(h.engine.converse(created.task.id, "q1", "status"));
      expect(status.reply).toContain("retrying automatically");
      expect(status.reply).not.toContain("waiting on you");
      h.clock.offset += 60 * 60_000;
      await h.pool.query("UPDATE sortie_coordinator.outbox SET available_at = now() WHERE completed_at IS NULL");
      await h.pass(2);
      expect(h.sortie.byAgent("alex")).toHaveLength(2);
      expect(h.sortie.byAgent("alex")[1]!.payload.agent).toBe("alex");
    } finally { await h.close(); }
  });

  test("a session Sortie no longer has is replaced automatically on a fresh session instead of failing quietly or asking the owner", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add maps" });
      await h.pass(2);
      const alex = h.sortie.byAgent("alex")[0]!;
      h.sortie.sessions.delete(alex.id);
      await h.pass(2);
      const state = (await stateOf(h, created.task.id))!;
      expect(state.status).toBe("active");
      expect(ownerHold(state)).toBeNull();
      expect(state.plan.steps["brief"]!.retryCode).toBe("lost");
      h.clock.offset += 60 * 60_000;
      await h.pool.query("UPDATE sortie_coordinator.outbox SET available_at = now() WHERE completed_at IS NULL");
      await h.pass(2);
      // The lost session was removed from the fake; the one left is the replacement.
      expect((await stateOf(h, created.task.id))!.status).toBe("active");
      expect(h.sortie.byAgent("alex").map((session) => session.id)).not.toContain(alex.id);
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
    } finally { await h.close(); }
  });
});

suite("resumed sessions that end without a handoff", () => {
  test("a resumed coder session that ends without a handoff is retried automatically on the same session and branch, keeping the PR", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add a bell icon" });
      let partial = true;
      const respond: typeof answer = (agent, stage) => agent === "coder" && partial
        ? (partial = false, handoff({ agent, headSha: SHA, pushed: true, branch: BRANCH, pullRequest: PR, structured: ICON_QUESTION }))
        : answer(agent, stage);
      await drive(h, respond, async () => (await stateOf(h, created.task.id))?.status === "blocked");
      await h.team.reply(created.task.id, { text: "Outline set" });
      await h.pass(2);
      const coder = h.sortie.byAgent("coder")[0]!;
      expect(coder.messages).toHaveLength(1);
      // The VM is lost mid-turn: the control plane ends the session with no handoff for this turn.
      coder.status = "stopped";
      coder.handoff = null;
      coder.seq++;
      (coder.events as unknown[]).push({ seq: coder.seq, type: "session.stopped", data: { handoff: null } });
      await h.pass(2);
      const state = (await stateOf(h, created.task.id))!;
      // A machine failure: retried on a durable timer, never an owner question and never "reply to retry".
      expect(state.status).toBe("active");
      expect(ownerHold(state)).toBeNull();
      expect(state.plan.steps["implementation"]!.status).toBe("retry_wait");
      expect(state.candidate).toEqual({ headSha: SHA, pullRequestUrl: PR.url });
      expect((await boardReplies(h, created.task.id)).some((text) => text.includes("Retrying automatically"))).toBe(true);
      // When the timer fires, the same session (same branch and PR) is continued; no second writer is started.
      h.clock.offset += 60 * 60_000;
      await h.pool.query("UPDATE sortie_coordinator.outbox SET available_at = now() WHERE completed_at IS NULL");
      await h.pass(2);
      expect(h.sortie.byAgent("coder")).toHaveLength(1);
      expect(coder.messages).toHaveLength(2);
    } finally { await h.close(); }
  });
});

suite("pending Board requests (no feature yet)", () => {
  const heldTask = async (h: Harness, text = "Add a dark mode toggle") => {
    const created = await h.team.tasks.create("features", { text });
    await h.pass();
    return created.task.id;
  };

  test("a Board request without a repository asks in the thread; the owner's reply starts the same request, no label or unblock needed", async () => {
    const h = await makeHarness({ config: { defaultRepository: null } });
    try {
      const taskId = await heldTask(h);
      const thread = await h.team.thread(taskId, { limit: 100 });
      expect(thread.message.task?.state).toBe("blocked");
      expect(thread.replies.map((reply) => reply.text)).toContain(PENDING_QUESTION);
      expect(h.sortie.sessions.size).toBe(0);
      // Status is answered; free text without a repository is answered and starts nothing.
      await h.team.reply(taskId, { text: "status" });
      await h.pass();
      expect((await boardReplies(h, taskId)).at(-1)).toContain("Status: not started — Board needs a repository");
      await h.team.reply(taskId, { text: "it should follow the system theme" });
      await h.pass();
      expect((await boardReplies(h, taskId)).at(-1)).toContain("Board needs a repository before it can start");
      // A stranger cannot select a repository.
      await h.team.as("mallory").reply(taskId, { text: "repo=evil/repo" });
      await h.pass(2);
      expect(h.sortie.sessions.size).toBe(0);
      expect((await h.team.thread(taskId, { limit: 1 })).message.labels["repo"]).toBeUndefined();
      // The owner's selection starts the same request with its original wording.
      await h.team.reply(taskId, { text: `repo=${REPO}` });
      await h.pass();
      const replies = await boardReplies(h, taskId);
      expect(replies).toContain(`Starting in ${REPO} with your original request.`);
      const state = (await stateOf(h, taskId))!;
      expect(state.repository).toBe(REPO);
      expect(state.request).toBe("Add a dark mode toggle");
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
      expect(h.sortie.byAgent("alex")[0]!.payload.repository).toBe(REPO);
      // The pending conversation's earlier messages are never replayed into the feature.
      await h.pass(2);
      expect((await stateOf(h, taskId))!.replies).toEqual([]);
      expect((await boardReplies(h, taskId)).filter((text) => text.includes("Starting in"))).toHaveLength(1);
      // A later owner message reaches the feature.
      await h.team.reply(taskId, { text: "status" });
      await h.pass();
      expect((await boardReplies(h, taskId)).at(-1)).toContain("Status: working");
    } finally { await h.close(); }
  });

  test("cancel on a held Board request cancels it; later messages start nothing", async () => {
    const h = await makeHarness({ config: { defaultRepository: null } });
    try {
      const taskId = await heldTask(h);
      await h.team.reply(taskId, { text: "cancel" });
      await h.pass(2);
      expect((await boardReplies(h, taskId)).at(-1)).toBe("Canceled. No work had started.");
      expect((await h.team.thread(taskId, { limit: 1 })).message.task?.state).toBe("canceled");
      await h.team.reply(taskId, { text: `repo=${REPO}` });
      await h.pass(2);
      expect(h.sortie.sessions.size).toBe(0);
      expect(await stateOf(h, taskId)).toBeNull();
    } finally { await h.close(); }
  });

  test("a restart that replays a handled message neither decides twice nor answers twice", async () => {
    const h = await makeHarness({ config: { defaultRepository: null } });
    try {
      const taskId = await heldTask(h);
      const cursor = await h.run(h.links.pendingCursor(taskId));
      await h.team.reply(taskId, { text: "status" });
      await h.pass();
      // Before the request starts: the cursor advance is lost, the recorded outcome is re-sent under the same id.
      await h.pool.query("UPDATE sortie_board.pending_tasks SET board_cursor = $2 WHERE task_id = $1", [taskId, cursor]);
      await h.pass();
      expect((await boardReplies(h, taskId)).filter((text) => text.startsWith("Status: not started"))).toHaveLength(1);
      await h.team.reply(taskId, { text: `repo=${REPO}` });
      await h.pass();
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
      // A crash lost the cursor advance (and the feature's cursor never moved): both messages are seen again.
      await h.pool.query("UPDATE sortie_board.pending_tasks SET board_cursor = $2, resolved_at = NULL WHERE task_id = $1", [taskId, cursor]);
      const restarted = makeEngine({ config: h.config, store: h.store, links: h.links, board: h.team, sortie: h.sortie.port, slack: null, github: h.github.port, now: Date.now });
      await h.run(restarted.checkAgents);
      await h.run(restarted.pass("restarted"));
      await h.run(restarted.pass("restarted"));
      const replies = await boardReplies(h, taskId);
      expect(replies.filter((text) => text.startsWith("Status: not started"))).toHaveLength(1);
      expect(replies.filter((text) => text.includes("Starting in"))).toHaveLength(1);
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
      const state = (await stateOf(h, taskId))!;
      expect(state.replies).toEqual([]);
      expect(state.ownerEvents).toEqual([]);
      const recorded = await h.pool.query("SELECT phase, outcome FROM sortie_board.board_messages WHERE task_id = $1 ORDER BY handled_at", [taskId]);
      expect(recorded.rows).toEqual([{ phase: "pending", outcome: "status" }, { phase: "pending", outcome: "repository_selected" }]);
    } finally { await h.close(); }
  });

  test("a request held by the previous version is picked up without replaying the owner's earlier text", async () => {
    const h = await makeHarness({ config: { defaultRepository: null } });
    try {
      const created = await h.team.tasks.create("features", { text: "Add search" });
      // As the previous version left it: claimed and blocked by the bridge, no pending record, an old owner reply.
      const claim = await h.team.as("board").tasks.claim(created.task.id, { token: claimToken(h.config.listenerSecret, created.task.id), lease: 600 });
      await claim.block("Add the label repo=owner/name to this task, then unblock it.", { kind: "needs_input" });
      await h.team.reply(created.task.id, { text: `repo=${REPO}` });
      await h.pass();
      expect(h.sortie.sessions.size).toBe(0);
      expect((await boardReplies(h, created.task.id)).at(-1)).toBe(PENDING_QUESTION);
      await h.pass();
      expect((await boardReplies(h, created.task.id)).filter((text) => text === PENDING_QUESTION)).toHaveLength(1);
      // A new answer starts it.
      await h.team.reply(created.task.id, { text: `repo=${REPO}` });
      await h.pass();
      expect((await stateOf(h, created.task.id))!.request).toBe("Add search");
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
    } finally { await h.close(); }
  });
});

suite("Linear: durable intake and bounded publication", () => {
  const setup = async (h: Harness, client: { postActivity: (input: { sessionId: string; content: { type: string; body: string }; idempotencyKey?: string }) => Promise<{ id: string }> }, board = h.team) => {
    const parsed = parseConfig({ BOARD_DATABASE_URL: h.url, BOARD_LISTENER_SECRET: "s".repeat(40),
      BOARD_SORTIE_URL: "https://sortie.example.com", BOARD_SORTIE_KEY_ID: "board", BOARD_SORTIE_HTTP_KEY_SECRET: "k".repeat(40),
      BOARD_PUBLIC_URL: "https://gateway.example.com", BOARD_PRIVATE_URL: "https://private.example.com",
      BOARD_OWNER_LOGIN: "owner@example.com", BOARD_DIRECTORY: "/tmp/board-test" });
    if (!parsed.ok) throw new Error("invalid test config");
    const bridge = await makeLinearBridge({
      config: { clientId: "client", clientSecret: Redacted.make("test"), webhookSecret: Redacted.make("secret"), ownerId: "owner", appUserId: "app",
        organizationIds: ["org"], teamIds: ["team"], token: { accessToken: Redacted.make("test"), expiresAt: Date.now() + 86400000 } },
      boardConfig: { ...parsed.config, ownerActor: h.config.ownerActor }, pool: h.pool, board, links: h.links, store: h.store, engine: h.engine, wake: () => {},
      client: { ...client, postComment: async () => ({ id: "c" }) } as never,
    });
    const session = (id: string) => ({ id, organizationId: "org", appUserId: "app", creatorId: "owner", creator: { id: "owner" }, issueId: `issue-${id}`,
      issue: { id: `issue-${id}`, title: "Build a form", description: `For settings repo: ${REPO}`, teamId: "team" } });
    const send = (value: unknown) => {
      const body = JSON.stringify(value);
      return bridge.handle(new Request("https://gateway.example.com/api/board/webhooks/linear", { method: "POST", body, headers: { "linear-signature": createHmac("sha256", "secret").update(body).digest("hex") } }));
    };
    const start = (id: string) => send({ type: "AgentSessionEvent", action: "created", organizationId: "org", appUserId: "app", oauthClientId: "client", webhookTimestamp: Date.now(), agentSession: session(id) });
    const prompt = (id: string, activity: string, body: string) => send({ type: "AgentSessionEvent", action: "prompted", organizationId: "org", appUserId: "app", oauthClientId: "client",
      webhookTimestamp: Date.now(), agentSession: session(id), agentActivity: { id: activity, userId: "owner", user: { id: "owner" }, content: { type: "prompt", body } } });
    return { bridge, start, prompt };
  };
  const featureTasks = async (h: Harness) => (await h.team.tasks.list({ channel: "features", state: "all", limit: 50 })).tasks;

  test("the webhook only persists a verified start; the drain creates the request once, and an early reply waits for it", async () => {
    const h = await makeHarness();
    try {
      const posts: { session: string; body: string }[] = [];
      const linear = await setup(h, { postActivity: async ({ sessionId, content }) => { posts.push({ session: sessionId, body: content.body }); return { id: "a" }; } });
      expect((await linear.start("d1")).status).toBe(200);
      expect((await linear.start("d1")).status).toBe(200); // Linear's retry.
      expect(await featureTasks(h)).toHaveLength(0);
      expect((await linear.prompt("d1", "act-early", "status")).status).toBe(200);
      await linear.bridge.pass();
      await linear.bridge.pass();
      expect(await featureTasks(h)).toHaveLength(1);
      expect(posts.some((post) => post.body.includes("not started") || post.body.startsWith("Status:"))).toBe(true);
      await h.pass(2);
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
      expect((await h.pool.query("SELECT status FROM sortie_board.linear_starts")).rows).toEqual([{ status: "started" }]);
      expect((await h.pool.query("SELECT completed, outcome FROM sortie_board.linear_replies WHERE id = 'linear:activity:act-early'")).rows[0]).toMatchObject({ completed: true });
    } finally { await h.close(); }
  });

  test("a start Board cannot record is retried a bounded number of times, then failed, counted and told to the owner", async () => {
    const h = await makeHarness();
    try {
      const posts: { type: string; body: string }[] = [];
      const broken = { as: (profile: string) => profile === "linear" ? { tasks: { create: async () => { throw new Error("board down"); } }, thread: async () => { throw new Error("board down"); } } : h.team.as(profile) } as never;
      const linear = await setup(h, { postActivity: async ({ content }) => { posts.push(content); return { id: "a" }; } }, broken);
      await linear.start("f1");
      for (let attempt = 0; attempt < 8; attempt++) {
        await linear.bridge.pass();
        await h.pool.query("UPDATE sortie_board.linear_starts SET available_at = now()");
      }
      expect((await h.pool.query("SELECT status, attempts, last_error FROM sortie_board.linear_starts")).rows[0]).toEqual({ status: "failed", attempts: 8, last_error: "Error" });
      expect(posts.filter((post) => post.type === "error" && post.body.includes("could not record this request"))).toHaveLength(1);
      expect(await h.run(h.links.failedDeliveries)).toBe(1);
      await linear.bridge.pass();
      expect((await h.pool.query("SELECT attempts FROM sortie_board.linear_starts")).rows[0].attempts).toBe(8);
    } finally { await h.close(); }
  });

  test("a status Linear rejects for good is recorded failed, reported on Board and not retried; the next state change is published", async () => {
    const h = await makeHarness();
    try {
      const posts: { session: string; body: string }[] = [];
      const control = { reject: false, calls: 0 };
      const linear = await setup(h, { postActivity: async ({ sessionId, content }) => {
        control.calls++;
        if (control.reject && sessionId === "p1") throw new LinearApiError("Linear API error: Entity not found", 200);
        posts.push({ session: sessionId, body: content.body });
        return { id: "a" };
      } });
      await linear.start("p1");
      await linear.start("p2");
      await linear.bridge.pass();
      await h.pass(2);
      control.reject = true;
      await linear.bridge.pass();
      const row = (await h.pool.query("SELECT failed_version, last_version, last_error FROM sortie_board.linear_sessions WHERE session_id = 'p1'")).rows[0];
      expect(row.failed_version).not.toBeNull();
      expect(Number(row.failed_version)).toBeGreaterThan(Number(row.last_version));
      expect(row.last_error).toBe("linear_rejected");
      // The other conversation is unaffected.
      expect(posts.some((post) => post.session === "p2" && post.body.startsWith("Board is working on"))).toBe(true);
      expect(await h.run(h.links.failedDeliveries)).toBe(1);
      const taskId = (await h.pool.query("SELECT task_id FROM sortie_board.linear_sessions WHERE session_id = 'p1'")).rows[0].task_id;
      expect((await boardReplies(h, taskId)).filter((text) => text.includes("could not publish its latest status to Linear (linear_rejected)"))).toHaveLength(1);
      // Not retried while the state is unchanged.
      const calls = control.calls;
      await linear.bridge.pass();
      await linear.bridge.pass();
      expect(control.calls).toBe(calls + 0 + 0);
      // A newer state gets its own delivery.
      control.reject = false;
      h.sortie.finish(h.sortie.byAgent("alex")[0]!.id, needsInput("CSV or JSON?"));
      await h.pass(2);
      await linear.bridge.pass();
      expect(posts.some((post) => post.session === "p1" && post.body.includes("CSV or JSON?"))).toBe(true);
      expect(await h.run(h.links.failedDeliveries)).toBe(0);
    } finally { await h.close(); }
  });

  test("transient publication failures are bounded per version and isolated per session", async () => {
    const h = await makeHarness();
    try {
      const control = { fail: true, calls: 0 };
      const linear = await setup(h, { postActivity: async ({ sessionId }) => {
        if (sessionId === "t1") { control.calls++; if (control.fail) throw new LinearApiError("Linear API request failed with status 503", 503); }
        return { id: "a" };
      } });
      await linear.start("t1");
      await linear.bridge.pass();
      for (let attempt = 0; attempt < 10; attempt++) {
        await h.pool.query("UPDATE sortie_board.linear_sessions SET retry_at = now() - interval '1 second'");
        await linear.bridge.pass();
      }
      expect(control.calls).toBe(8);
      const row = (await h.pool.query("SELECT failures, failed_version, last_error FROM sortie_board.linear_sessions WHERE session_id = 't1'")).rows[0];
      expect(row).toMatchObject({ failures: 8, last_error: "linear_http_503" });
      expect(row.failed_version).not.toBeNull();
    } finally { await h.close(); }
  });
});

suite("review fixes", () => {
  test("an owner message more than a page behind the latest reply is still handled, once", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add export" });
      await h.pass(2);
      h.sortie.finish(h.sortie.byAgent("alex")[0]!.id, needsInput("CSV or JSON?"));
      await h.pass(2);
      // The owner answers, then 150 other messages arrive before Board reads the thread again.
      await h.team.reply(created.task.id, { text: "CSV" });
      for (let index = 0; index < 150; index++) await h.team.as("mallory").reply(created.task.id, { text: `noise ${index}` });
      await h.pass(3);
      const state = (await stateOf(h, created.task.id))!;
      expect(state.replies).toEqual(["CSV"]);
      expect(state.status).toBe("active");
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
      expect(h.sortie.byAgent("alex")[0]!.messages.filter((message) => message.text.includes("CSV"))).toHaveLength(1);
      await h.pass(2);
      expect((await stateOf(h, created.task.id))!.replies).toEqual(["CSV"]);
    } finally { await h.close(); }
  });

  test("repeating the current repository while work runs changes nothing and says so", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add export" });
      await h.pass(2);
      const before = (await stateOf(h, created.task.id))!;
      const outcome = await h.run(h.engine.converse(created.task.id, "again", `repo=${REPO}`));
      expect(outcome.outcome).toBe("repository_unchanged");
      const after = (await stateOf(h, created.task.id))!;
      expect(after.version).toBe(before.version);
      expect(after.replies).toEqual([]);
    } finally { await h.close(); }
  });

  test("a Linear answer Linear rejects for good is recorded failed and counted, never retried", async () => {
    const h = await makeHarness();
    try {
      const parsed = parseConfig({ BOARD_DATABASE_URL: h.url, BOARD_LISTENER_SECRET: "s".repeat(40),
        BOARD_SORTIE_URL: "https://sortie.example.com", BOARD_SORTIE_KEY_ID: "board", BOARD_SORTIE_HTTP_KEY_SECRET: "k".repeat(40),
        BOARD_PUBLIC_URL: "https://gateway.example.com", BOARD_PRIVATE_URL: "https://private.example.com",
        BOARD_OWNER_LOGIN: "owner@example.com", BOARD_DIRECTORY: "/tmp/board-test" });
      if (!parsed.ok) throw new Error("invalid test config");
      let calls = 0;
      const bridge = await makeLinearBridge({
        config: { clientId: "client", clientSecret: Redacted.make("test"), webhookSecret: Redacted.make("secret"), ownerId: "owner", appUserId: "app",
          organizationIds: ["org"], teamIds: ["team"], token: { accessToken: Redacted.make("test"), expiresAt: Date.now() + 86400000 } },
        boardConfig: { ...parsed.config, ownerActor: h.config.ownerActor }, pool: h.pool, board: h.team, links: h.links, store: h.store, engine: h.engine, wake: () => {},
        client: { postActivity: async ({ idempotencyKey }: { idempotencyKey?: string }) => {
          if (idempotencyKey?.startsWith("board:reply:")) { calls++; throw new LinearApiError("Linear API request failed with status 403", 403); }
          return { id: "a" };
        }, postComment: async () => ({ id: "c" }) } as never,
      });
      const task = await h.team.tasks.create("features", { text: "Build a form", labels: { repo: REPO } });
      await h.pool.query("INSERT INTO sortie_board.linear_sessions (session_id, task_id, issue_id) VALUES ('s', $1, 'i')", [task.task.id]);
      await h.pool.query("INSERT INTO sortie_board.linear_replies (id, session_id, text, cancel) VALUES ('r', 's', 'status', false)");
      await bridge.pass();
      await h.pool.query("UPDATE sortie_board.linear_replies SET available_at = now()");
      await bridge.pass();
      expect(calls).toBe(1);
      expect((await h.pool.query("SELECT completed, outcome, reply_status, last_error FROM sortie_board.linear_replies WHERE id = 'r'")).rows[0])
        .toEqual({ completed: true, outcome: "status", reply_status: "failed", last_error: "linear_http_403" });
      expect(await h.run(h.links.failedDeliveries)).toBe(1);
      expect((await boardReplies(h, task.task.id)).some((text) => text.includes("could not answer an owner message in Linear (linear_http_403)"))).toBe(true);
    } finally { await h.close(); }
  });
});

describe("secret redaction", () => {
  test("credential shapes are redacted from published text; SHAs and PR URLs are kept", () => {
    const text = [
      "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 and github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
      "slack xoxb-1234567890-abcdefghij, key sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      "aws AKIAABCDEFGHIJKLMNOP url postgres://board:hunter2secret@db.internal/board",
      "header Authorization: Bearer abcdefghijklmnop0123456789 password=supersecretvalue",
      `PR https://github.com/${REPO}/pull/7 at ${SHA}`,
    ].join("\n");
    const out = redactSecrets(text);
    for (const secret of ["ghp_", "github_pat_", "xoxb-", "sk-ant", "AKIAABCD", "hunter2", "abcdefghijklmnop0123456789", "supersecretvalue"]) expect(out).not.toContain(secret);
    expect(out).toContain(`https://github.com/${REPO}/pull/7 at ${SHA}`);
    expect(out).toContain("postgres://[redacted]@db.internal/board");
  });
});

suite("finished Board conversations remain responsive", () => {
  test("status and follow-up on an answered task are answered through the normal pass", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "What is two plus two?", labels: { repo: REPO } });
      await h.pass();
      const alex = h.sortie.byAgent("alex")[0]!;
      h.sortie.finish(alex.id, handoff({ agent: "alex", structured: { status: "answered", summary: "Four.", repository: null, openQuestions: [] } }));
      await h.pass(3);
      expect((await stateOf(h, created.task.id))!.status).toBe("answered");
      await h.team.reply(created.task.id, { text: "status" });
      await h.pass(2);
      expect((await boardReplies(h, created.task.id)).some((text) => text.includes("Status: answered"))).toBe(true);
      await h.team.reply(created.task.id, { text: "Please explain" });
      await h.pass(2);
      expect((await boardReplies(h, created.task.id)).some((text) => text.includes("already answered"))).toBe(true);
      expect(h.sortie.byAgent("alex")).toHaveLength(1);
    } finally { await h.close(); }
  });
  test("a canceled task still answers status without restarting", async () => {
    const h = await makeHarness();
    try {
      const created = await h.team.tasks.create("features", { text: "Add export", labels: { repo: REPO } });
      await h.pass();
      await h.team.tasks.cancel(created.task.id, "stop");
      await h.pass(3);
      await h.team.reply(created.task.id, { text: "status" });
      await h.pass(2);
      expect((await boardReplies(h, created.task.id)).some((text) => text.includes("Status: canceled"))).toBe(true);
      expect((await stateOf(h, created.task.id))!.status).toBe("canceled");
    } finally { await h.close(); }
  });
});
