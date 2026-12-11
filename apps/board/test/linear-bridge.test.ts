import { describe, expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import { createHmac } from "node:crypto";
import { parseConfig } from "../src/Config.ts";
import { featureIdFor } from "../src/Engine.ts";
import { intakeLogLine, makeLinearBridge, rejectedResponseLogLine } from "../src/LinearBridge.ts";
import { databaseUrl, handoff, makeHarness, REPO } from "./harness.ts";

const suite = databaseUrl ? describe : describe.skip;

const setup = async (h: Awaited<ReturnType<typeof makeHarness>>) => {
  const parsed = parseConfig({ BOARD_DATABASE_URL: h.url, BOARD_LISTENER_SECRET: "s".repeat(40),
    BOARD_SORTIE_URL: "https://sortie.example.com", BOARD_SORTIE_KEY_ID: "board", BOARD_SORTIE_HTTP_KEY_SECRET: "k".repeat(40),
    BOARD_PUBLIC_URL: "https://gateway.example.com", BOARD_PRIVATE_URL: "https://private.example.com",
    BOARD_OWNER_LOGIN: "owner@example.com", BOARD_DIRECTORY: "/tmp/board-test", BOARD_DEFAULT_REPOSITORY: REPO });
  if (!parsed.ok) throw new Error("invalid test config");
  const posts: string[] = [];
  const deps = { config: { clientId: "client", clientSecret: Redacted.make("test"), webhookSecret: Redacted.make("secret"),
    ownerId: "owner", appUserId: "app", organizationIds: ["org"], teamIds: ["team"],
    token: { accessToken: Redacted.make("test"), expiresAt: Date.now() + 86400000 } },
    boardConfig: { ...parsed.config, ownerActor: h.config.ownerActor }, pool: h.pool, board: h.team,
    links: h.links, store: h.store, engine: h.engine, wake: () => {},
    client: { postActivity: async ({ content }: { content: { body: string } }) => { posts.push(content.body); return { id: "activity" }; }, postComment: async () => ({ id: "comment" }) },
  };
  const payload = { type: "AgentSessionEvent", action: "created", organizationId: "org", appUserId: "app", oauthClientId: "client",
    webhookTimestamp: Date.now(), agentSession: { id: "session", organizationId: "org", appUserId: "app", creatorId: "owner",
      creator: { id: "owner" }, issueId: "issue", issue: { id: "issue", title: "Build a form", description: "For settings", teamId: "team" } } };
  const request = (value: unknown, signature?: string) => {
    const body = JSON.stringify(value);
    return new Request("https://gateway.example.com/api/board/webhooks/linear", { method: "POST", body,
      headers: { "linear-signature": signature ?? createHmac("sha256", "secret").update(body).digest("hex") } });
  };
  return { deps, payload, request, posts };
};

suite("durable Linear bridge", () => {
  test("restart preserves intake, deduplicates delivery, and routes an owner Stop to its feature", async () => {
    const h = await makeHarness();
    try {
      const { deps, payload, request, posts } = await setup(h);
      const first = await makeLinearBridge(deps);
      expect((await first.handle(request(payload))).status).toBe(200);
      const restarted = await makeLinearBridge(deps);
      expect((await restarted.handle(request(payload))).status).toBe(200);
      // The webhook only persisted the verified start, once; the drain creates the Board request.
      expect((await h.pool.query("SELECT count(*)::int n FROM sortie_board.linear_starts")).rows[0].n).toBe(1);
      expect((await h.pool.query("SELECT count(*)::int n FROM sortie_board.linear_sessions")).rows[0].n).toBe(0);
      await restarted.pass();
      expect((await h.pool.query("SELECT count(*)::int n FROM sortie_board.linear_sessions")).rows[0].n).toBe(1);
      expect(posts).toHaveLength(1);
      await h.pass();
      const mapping = (await h.pool.query("SELECT task_id FROM sortie_board.linear_sessions")).rows[0];
      const link = await h.run(h.links.byTask(mapping.task_id));
      expect(link).not.toBeNull();
      expect((await restarted.handle(request({ ...payload, action: "prompted", agentActivity: { id: "stop-event", userId: "owner",
        user: { id: "owner" }, signal: "stop", content: { type: "prompt", body: "Stop" } } }))).status).toBe(200);
      await restarted.pass();
      expect((await h.run(h.store.loadFeature(link!.featureId)))?.status).toBe("canceled");
    } finally { await h.close(); }
  });

  test("an answered feature posts the answer itself back to the Linear session, once", async () => {
    const h = await makeHarness();
    try {
      const { deps, payload, request, posts } = await setup(h);
      const bridge = await makeLinearBridge(deps);
      await bridge.handle(request(payload));
      await bridge.pass();
      await h.pass(2);
      const alex = h.sortie.byAgent("alex")[0]!;
      h.sortie.finish(alex.id, handoff({ agent: "alex", structured: { status: "answered", summary: "The README documents the Board bridge.", repository: null, specRevision: "1", tasks: [], blockers: [], candidate: null } }));
      await h.pass(3);
      const mapping = (await h.pool.query("SELECT task_id FROM sortie_board.linear_sessions")).rows[0];
      expect((await h.run(h.store.loadFeature(featureIdFor(mapping.task_id))))?.status).toBe("answered");
      await bridge.pass();
      await bridge.pass();
      expect(posts.at(-1)).toBe("The README documents the Board bridge.");
      expect(posts.filter((body) => body.includes("The README documents"))).toHaveLength(1);
      expect(h.sortie.byAgent("coder")).toEqual([]);
    } finally { await h.close(); }
  });

  test("webhook outcomes are logged as kind or code only, never payload, text, ids or secrets", async () => {
    const h = await makeHarness();
    const lines: string[] = [];
    const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    const capture = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    console.log = console.info = console.warn = console.error = capture;
    try {
      const { deps, payload, request } = await setup(h);
      const bridge = await makeLinearBridge(deps);
      await bridge.handle(request(payload));
      await bridge.handle(request({ ...payload, agentSession: { ...payload.agentSession, creatorId: "stranger", creator: { id: "stranger" } }, webhookTimestamp: Date.now() + 1 }));
      await bridge.handle(request(payload, "0".repeat(64)));
    } finally {
      Object.assign(console, original);
      await h.close();
    }
    const text = lines.join("\n");
    expect(text).toContain("linear webhook accepted kind=start type=AgentSessionEvent action=created");
    expect(text).toContain("linear webhook rejected code=not-owner type=AgentSessionEvent action=created");
    expect(text).toContain("linear webhook rejected http=401 code=bad-signature");
    for (const secret of ["For settings", "Build a form", "stranger", "session", "issue", "secret", "client"]) expect(text).not.toContain(secret);
  });
});

describe("webhook log lines", () => {
  test("untrusted type and action labels cannot inject text", () => {
    expect(intakeLogLine({ status: "ignored", reason: "replay" }, { type: "Evil\nsecret=1", action: "created" })).toBe("linear webhook ignored reason=replay type=other action=created");
    expect(rejectedResponseLogLine(500, "Bearer abc123")).toBe("linear webhook rejected http=500 code=other");
  });
});
