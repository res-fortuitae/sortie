import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { createHmac } from "node:crypto";
import { featureIdFor } from "../src/Engine.ts";
import { publicHandler } from "../src/Gateway.ts";
import { ownerMessage, repositoryIn, slackInbox, type SlackDeps, verifySlackSignature } from "../src/Slack.ts";
import { databaseUrl, handoff, type Harness, makeHarness } from "./harness.ts";

const SECRET = Redacted.make("slack-signing-secret-for-tests-0000");
const config = { signingSecret: SECRET, botToken: Redacted.make("xoxb-test"), teamIds: new Set(["T1"]), ownerUserIds: new Set(["UOWNER"]) };

const sign = (body: string, now = Date.now()) => {
  const timestamp = String(Math.floor(now / 1000));
  return { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", Redacted.value(SECRET)).update(`v0:${timestamp}:${body}`).digest("hex")}` };
};
const callback = (event: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: "event_callback", team_id: "T1", event_id: "Ev1", event, ...extra });
const mention = (overrides: Record<string, unknown> = {}) => ({ type: "app_mention", user: "UOWNER", channel: "C1", ts: "100.1", text: "<@UBOT> add a dark mode", ...overrides });

describe("Slack signatures and filtering", () => {
  test("a request is authentic only with the right secret, a fresh timestamp and the exact body", () => {
    const body = "{\"a\":1}";
    const headers = new Headers(sign(body));
    expect(verifySlackSignature(SECRET, headers, body, Date.now())).toBe(true);
    expect(verifySlackSignature(SECRET, headers, `${body} `, Date.now())).toBe(false);
    expect(verifySlackSignature(Redacted.make("other-secret-other-secret-other"), headers, body, Date.now())).toBe(false);
    expect(verifySlackSignature(SECRET, headers, body, Date.now() + 10 * 60_000)).toBe(false);
    expect(verifySlackSignature(SECRET, new Headers(), body, Date.now())).toBe(false);
    expect(verifySlackSignature(SECRET, new Headers({ ...sign(body), "x-slack-signature": "v0=zz" }), body, Date.now())).toBe(false);
  });

  test("only the allowlisted owner in an allowlisted workspace is an owner message", () => {
    expect(ownerMessage(config, callback(mention()))).toMatchObject({ kind: "mention", user: "UOWNER", root: "100.1", text: "add a dark mode" });
    expect(ownerMessage(config, callback(mention({ user: "UOTHER" })))).toBeNull();
    expect(ownerMessage(config, callback(mention(), { team_id: "T2" }))).toBeNull();
    expect(ownerMessage(config, callback(mention({ bot_id: "B1" })))).toBeNull();
    expect(ownerMessage(config, callback(mention({ subtype: "message_changed" })))).toBeNull();
    expect(ownerMessage(config, callback(mention({ user_team: "T2" })))).toBeNull();
    expect(ownerMessage(config, callback({ type: "message", user: "UOWNER", channel: "C1", ts: "1.1", text: "hello channel" }))).toBeNull();
    expect(ownerMessage(config, callback({ type: "reaction_added", user: "UOWNER" }))).toBeNull();
  });

  test("direct messages and thread replies are recognized, with the thread's root as the conversation", () => {
    expect(ownerMessage(config, callback({ type: "message", channel_type: "im", user: "UOWNER", channel: "D1", ts: "5.1", text: "build X" }))).toMatchObject({ kind: "direct", root: "5.1" });
    expect(ownerMessage(config, callback({ type: "message", user: "UOWNER", channel: "C1", ts: "6.2", thread_ts: "6.1", text: "answer" }))).toMatchObject({ kind: "reply", root: "6.1" });
  });

  test("a repository can be named in the request", () => {
    expect(repositoryIn("add x repo=res-fortuitae/demo please")).toBe("res-fortuitae/demo");
    expect(repositoryIn("repo: a.b/c-d")).toBe("a.b/c-d");
    expect(repositoryIn("no repo here")).toBeNull();
  });
});

const suite = databaseUrl ? describe : describe.skip;

suite("Slack intake and replies", () => {
  let h: Harness;
  let posts: { channel: string; thread: string; text: string }[] = [];
  let handle: (request: Request) => Promise<Response>;

  const send = (payload: unknown, headers?: Record<string, string>) => {
    const body = JSON.stringify(payload);
    return handle(new Request("https://gateway.example.com/api/board/webhooks/slack", { method: "POST", headers: { "content-type": "application/json", ...(headers ?? sign(body)) }, body }));
  };

  beforeAll(async () => {
    h = await makeHarness({ slack: (thread, text) => Effect.sync(() => { posts.push({ channel: thread.channel, thread: thread.thread, text }); }) });
    const slack: SlackDeps = {
      config, ownerActor: h.config.ownerActor, intakeChannel: "features", defaultRepository: h.config.defaultRepository, board: h.team, links: h.links, engine: h.engine,
      post: (thread, text) => Effect.sync(() => { posts.push({ channel: thread.channel, thread: thread.thread, text }); }), now: Date.now, wake: () => undefined,
    };
    h.engine.register(slackInbox(slack));
    handle = publicHandler({
      callbackKey: { id: "board", secret: Redacted.make("k".repeat(40)) }, store: h.store, wake: () => undefined,
      mcp: { secret: h.config.listenerSecret, store: h.store, links: h.links, board: h.team, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research", now: Date.now },
      slack,
    });
  });
  afterAll(async () => { await h.close(); });

  const tasks = async () => (await h.team.tasks.list({ channel: "features", state: "all", limit: 50 })).tasks.map((item) => item.message);

  test("answers Slack's URL verification, and refuses unsigned or badly signed requests", async () => {
    const challenge = await send({ type: "url_verification", challenge: "abc123" });
    expect(await challenge.json()).toEqual({ challenge: "abc123" });
    expect((await send(callback(mention()), {})).status).toBe(401);
    expect((await send(callback(mention()), { ...sign("{}") })).status).toBe(401);
    expect((await send(callback(mention()), sign(JSON.stringify(callback(mention())), Date.now() - 3_600_000))).status).toBe(401);
    expect(await tasks()).toHaveLength(0);
  });

  test("events from other users, workspaces or bots are acknowledged and ignored", async () => {
    for (const payload of [callback(mention({ user: "UOTHER" })), callback(mention(), { team_id: "T9" }), callback(mention({ bot_id: "B1" }))]) {
      expect((await send(payload)).status).toBe(204);
    }
    await h.pass();
    expect(await tasks()).toHaveLength(0);
    expect((await h.pool.query("SELECT count(*)::int AS n FROM sortie_board.inbox")).rows[0].n).toBe(0);
    expect(posts).toHaveLength(0);
  });

  test("an owner mention becomes one Board task and one feature, even when Slack redelivers it", async () => {
    const payload = callback(mention({ text: "<@UBOT> repo=res-fortuitae/demo add a dark mode" }));
    expect((await send(payload)).status).toBe(204);
    expect((await send(payload)).status).toBe(204);
    // Acknowledged once persisted; the drain creates the task.
    expect(await tasks()).toHaveLength(0);
    await h.pass();
    const found = await tasks();
    expect(found).toHaveLength(1);
    expect(found[0]!.labels["source"]).toBe("slack");
    expect(found[0]!.labels["repo"]).toBe("res-fortuitae/demo");
    expect(posts.filter((post) => post.text.includes("Board picked this up"))).toHaveLength(1);
    expect(posts[0]).toMatchObject({ channel: "C1", thread: "100.1" });
    await h.pass(2);
    const state = (await Effect.runPromise(h.store.loadFeature(featureIdFor(found[0]!.id))))!;
    expect(state.status).toBe("active");
    expect(state.owner).toBe(h.config.ownerActor);
    expect(state.request).toContain("add a dark mode");
    expect(h.sortie.byAgent("alex")).toHaveLength(1);
  });

  test("progress notes and questions are posted back into the Slack thread, once", async () => {
    const alex = h.sortie.byAgent("alex")[0]!;
    h.sortie.finish(alex.id, handoff({ agent: "alex", structured: { status: "needs_input", summary: "Need a choice", repository: null, specRevision: "1", openQuestions: ["Light or dark by default?"] } }));
    await h.pass(3);
    const asked = posts.filter((post) => post.text.includes("Light or dark by default?"));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ channel: "C1", thread: "100.1" });
    await h.pass(2);
    expect(posts.filter((post) => post.text.includes("Light or dark by default?"))).toHaveLength(1);
  });

  test("the owner's thread reply resumes a blocked feature, and a stranger's reply does not", async () => {
    const [task] = await tasks();
    await send(callback({ type: "message", user: "UOTHER", channel: "C1", ts: "100.2", thread_ts: "100.1", text: "use light" }));
    await h.pass(2);
    expect((await Effect.runPromise(h.store.loadFeature(featureIdFor(task!.id))))!.status).toBe("blocked");
    expect((await send(callback({ type: "message", user: "UOWNER", channel: "C1", ts: "100.3", thread_ts: "100.1", text: "dark by default" }))).status).toBe(204);
    await h.pass(2);
    const state = (await Effect.runPromise(h.store.loadFeature(featureIdFor(task!.id))))!;
    expect(state.status).toBe("active");
    expect(state.replies).toEqual(["dark by default"]);
    expect((await h.team.thread(task!.id, { limit: 50 })).message.task?.state).toBe("claimed");
    // The answer continues the lead's own session.
    expect(h.sortie.byAgent("alex")).toHaveLength(1);
    expect(h.sortie.byAgent("alex")[0]!.messages.at(-1)!.text).toContain("dark by default");
  });

  test("saying cancel in the thread cancels the feature and its Board task", async () => {
    const [task] = await tasks();
    expect((await send(callback({ type: "message", user: "UOWNER", channel: "C1", ts: "100.4", thread_ts: "100.1", text: "cancel" }))).status).toBe(204);
    await h.pass(3);
    expect((await Effect.runPromise(h.store.loadFeature(featureIdFor(task!.id))))!.status).toBe("canceled");
    expect((await h.team.thread(task!.id, { limit: 50 })).message.task?.state).toBe("canceled");
    expect(h.sortie.byAgent("alex").at(-1)!.stopped).toBe(true); // The live (resumed) session is stopped.
  });

  test("a direct message starts a feature in its own thread, and a reply in an unknown thread starts nothing", async () => {
    const before = (await tasks()).length;
    await send(callback({ type: "message", user: "UOWNER", channel: "C1", ts: "300.2", thread_ts: "300.1", text: "do something" }));
    await h.pass();
    expect(await tasks()).toHaveLength(before);
    await send(callback({ type: "message", channel_type: "im", user: "UOWNER", channel: "D1", ts: "400.1", text: "add export" }));
    await h.pass();
    expect(await tasks()).toHaveLength(before + 1);
    expect(posts.at(-1)).toMatchObject({ channel: "D1", thread: "400.1" });
    // An empty mention asks what to build instead of creating work.
    await send(callback(mention({ ts: "500.1", text: "<@UBOT>" })));
    await h.pass();
    expect(await tasks()).toHaveLength(before + 1);
    expect(posts.at(-1)).toMatchObject({ channel: "C1", thread: "500.1" });
  });

  test("a read-only question is answered in its Slack thread, once, and completes its Board task", async () => {
    await send(callback({ type: "message", channel_type: "im", user: "UOWNER", channel: "D2", ts: "600.1", text: "how do retries back off?" }));
    await h.pass();
    const task = (await tasks()).find((item) => item.text.includes("how do retries back off"))!;
    await h.pass(2);
    const alex = h.sortie.byAgent("alex").at(-1)!;
    h.sortie.finish(alex.id, handoff({ agent: "alex", structured: { status: "answered", summary: "Retries back off exponentially.", repository: null, specRevision: "1", tasks: [], blockers: [], candidate: null } }));
    await h.pass(3);
    expect((await Effect.runPromise(h.store.loadFeature(featureIdFor(task.id))))!.status).toBe("answered");
    expect(posts.filter((post) => post.channel === "D2" && post.text.includes("Retries back off exponentially."))).toHaveLength(1);
    expect((await h.team.thread(task.id, { limit: 50 })).message.task?.state).toBe("completed");
    await h.pass(2);
    expect(posts.filter((post) => post.text.includes("Retries back off exponentially."))).toHaveLength(1);
  });
});
