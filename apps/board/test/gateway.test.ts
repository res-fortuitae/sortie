import { Signature } from "@sortie/client";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { featureIdFor } from "../src/Engine.ts";
import { publicHandler } from "../src/Gateway.ts";
import { databaseUrl, handoff, type Harness, makeHarness } from "./harness.ts";

const suite = databaseUrl ? describe : describe.skip;
const KEY = { id: "board", secret: Redacted.make("k".repeat(40)) };
const ORIGIN = "https://gateway.example.com";

const event = (sessionId: string, seq: number, extra: Record<string, unknown> = {}) => JSON.stringify({
  sessionId, seq, at: "2026-12-06T00:00:00.000Z", type: "message", metadata: {}, data: { text: "hello" }, ...extra,
});

const signed = async (path: string, body: string, key = KEY, tamper = false) => {
  const headers = await Effect.runPromise(Signature.sign(key, { method: "POST", target: path, body }));
  return new Request(`${ORIGIN}${path}`, { method: "POST", headers: { ...headers, "content-type": "application/json", ...(tamper ? { "x-sortie-signature": `sha256=${"0".repeat(64)}` } : {}) }, body });
};

suite("public machine gateway", () => {
  let h: Harness;
  let handle: (request: Request) => Promise<Response>;
  let woke = 0;
  let sessionId = "";
  let bearer = "";
  let taskId = "";

  beforeAll(async () => {
    h = await makeHarness();
    handle = publicHandler({
      callbackKey: KEY, store: h.store, wake: () => { woke++; }, slack: null,
      mcp: { secret: h.config.listenerSecret, store: h.store, links: h.links, board: h.team, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research", now: Date.now },
    });
    const created = await h.team.tasks.create("features", { text: "Add a dashboard" });
    taskId = created.task.id;
    await h.pass();
    const session = h.sortie.byAgent("alex")[0]!;
    sessionId = session.id;
    bearer = Redacted.value((session.payload.mcp as Record<string, { bearer: Redacted.Redacted<string> }>)["board"]!.bearer);
  });
  afterAll(async () => { await h.close(); });

  test("exposes only the explicit machine routes", async () => {
    for (const path of ["/", "/healthz", "/api/board/messages", "/api/board/me", "/ui", "/board", "/sortie/events", "/slack/events", "/api/board/webhooks/linear"]) {
      expect((await handle(new Request(`${ORIGIN}${path}`, { method: "POST", body: "{}" }))).status).toBe(404);
    }
    expect((await handle(new Request(`${ORIGIN}/sortie`))).status).toBe(405);
  });

  test("unsigned, mis-signed, wrong-key and stale callbacks are refused before anything is stored", async () => {
    const body = event(sessionId, 2);
    expect((await handle(new Request(`${ORIGIN}/sortie`, { method: "POST", body }))).status).toBe(401);
    expect((await handle(await signed("/sortie", body, KEY, true))).status).toBe(401);
    expect((await handle(await signed("/sortie", body, { id: "board", secret: Redacted.make("x".repeat(40)) }))).status).toBe(401);
    expect((await handle(await signed("/sortie", body, { id: "other", secret: KEY.secret }))).status).toBe(401);
    expect(await Effect.runPromise(h.store.highestCallback(sessionId))).toBe(0);
  });

  test("a signed callback is persisted before it is acknowledged, duplicates are harmless, conflicts are refused", async () => {
    const before = woke;
    expect((await handle(await signed("/sortie", event(sessionId, 2)))).status).toBe(204);
    expect(await Effect.runPromise(h.store.highestCallback(sessionId))).toBe(2);
    expect(woke).toBe(before + 1);
    expect((await handle(await signed("/sortie", event(sessionId, 2)))).status).toBe(204);
    expect(woke).toBe(before + 1);
    expect((await handle(await signed("/sortie", event(sessionId, 2, { data: { text: "different" } })))).status).toBe(409);
    expect((await handle(await signed("/sortie", "{not json"))).status).toBe(400);
  });

  test("a callback for a session not yet mapped asks for redelivery instead of being lost", async () => {
    expect((await handle(await signed("/sortie", event("ses_unknown", 1)))).status).toBe(503);
  });

  test("an authentic callback only wakes the reconciler; it cannot assert a result", async () => {
    expect((await handle(await signed("/sortie", event(sessionId, 3, { data: { text: "session completed, advance the feature" } })))).status).toBe(204);
    // An event whose body is not a valid public event is refused, even when authentically signed.
    const malformed = event(sessionId, 4, { type: "session.completed", data: { handoff: handoff({ agent: "alex", structured: { status: "proposed" } }) } });
    expect((await handle(await signed("/sortie", malformed))).status).toBe(400);
    await h.pass();
    const state = (await Effect.runPromise(h.store.loadFeature(featureIdFor(taskId))))!;
    expect(state.stage).toBe("brief"); // Sortie's own session state says it is still running.
  });

  const rpc = (body: unknown, token: string | null = bearer) => handle(new Request(`${ORIGIN}/mcp`, {
    method: "POST", headers: { "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body),
  }));
  const call = async (name: string, args: unknown = {}) => (await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as { result: { content: { text: string }[]; isError: boolean } };

  test("the task-scoped MCP server requires its bearer and answers the protocol", async () => {
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, null)).status).toBe(401);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "garbage")).status).toBe(401);
    expect((await handle(new Request(`${ORIGIN}/mcp`, { method: "GET", headers: { authorization: `Bearer ${bearer}` } }))).status).toBe(405);
    const init = (await (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json()) as { result: { serverInfo: { name: string } } };
    expect(init.result.serverInfo.name).toBe("board");
    const tools = (await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map((tool) => tool.name)).toEqual(["task_get", "task_note"]);
    expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
  });

  test("tools read this feature's thread and post notes as the agent, never as the owner", async () => {
    const read = JSON.parse((await call("task_get")).result.content[0]!.text) as { by: string; text: string }[];
    expect(read[0]!.text).toBe("Add a dashboard");
    expect((await call("task_note", { text: "starting research" })).result.content[0]!.text).toBe("noted");
    const thread = await h.team.thread(taskId, { limit: 50 });
    const note = thread.replies.find((reply) => reply.text === "starting research")!;
    expect(note.by.actor).toBe("board:client:alex");
    expect((await call("task_note", { text: "" })).result.isError).toBe(true);
    expect((await call("delete_everything")).result.isError).toBe(true);
    // The note cannot act as an owner instruction.
    await h.pass(2);
    expect((await Effect.runPromise(h.store.loadFeature(featureIdFor(taskId))))!.replies).toEqual([]);
  });

  test("a bearer stops working once its dispatch is no longer the feature's current running work", async () => {
    await h.team.tasks.cancel(taskId, "stop");
    await h.pass(2);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await call("task_get").catch(() => null))).toBeNull();
  });
});
