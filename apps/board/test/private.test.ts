import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { board, type Board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { featureIdFor } from "../src/Engine.ts";
import { gatePrivate, isOwnerMessage, ownerAuthenticate, type OwnerPolicy } from "../src/Identity.ts";
import { ownerClient, privateHandler } from "../src/Gateway.ts";
import { databaseUrl, type Harness, makeHarness, REPO } from "./harness.ts";

const LOGIN = "owner@example.com";
const ACTOR = `tailscale:user:${LOGIN}`;
const policy: OwnerPolicy = { ownerLogin: LOGIN, privateHost: "box.tailnet.ts.net", privateUrl: "https://box.tailnet.ts.net" };
const owners = new Set([ACTOR]);

const headers = (extra: Record<string, string> = {}) => ({ host: policy.privateHost, "tailscale-user-login": LOGIN, ...extra });

describe("private listener gate", () => {
  const gate = (init: Record<string, string>) => gatePrivate(policy, new Headers(init));
  test("only the owner's Tailscale login on Tailscale's host is let in", () => {
    expect(gate(headers())).toEqual({ ok: true, login: LOGIN });
    expect(gate(headers({ "tailscale-user-login": "OWNER@example.com" }))).toEqual({ ok: true, login: LOGIN });
    expect(gate(headers({ "tailscale-user-login": "friend@example.com" }))).toMatchObject({ ok: false, status: 403 });
    expect(gate({ host: policy.privateHost })).toMatchObject({ ok: false, status: 401 });
    expect(gate(headers({ "tailscale-user-login": "bad login+x@example.com" }))).toMatchObject({ ok: false, status: 401 });
    expect(gate(headers({ host: "127.0.0.1:4100" }))).toMatchObject({ ok: false, status: 421 });
    expect(gate(headers({ host: "evil.example.com" }))).toMatchObject({ ok: false, status: 421 });
  });

  test("another site's page cannot act as the owner", () => {
    expect(gate(headers({ "sec-fetch-site": "cross-site" }))).toMatchObject({ ok: false, status: 403 });
    expect(gate(headers({ "sec-fetch-site": "same-site" }))).toMatchObject({ ok: false, status: 403 });
    expect(gate(headers({ origin: "https://evil.example.com" }))).toMatchObject({ ok: false, status: 403 });
    expect(gate(headers({ "sec-fetch-site": "same-origin", origin: policy.privateUrl }))).toMatchObject({ ok: true });
    expect(gate(headers({ "sec-fetch-site": "none" }))).toMatchObject({ ok: true });
  });
});

describe("who counts as the owner on Board", () => {
  const message = (by: { actor: string; principal: string; profile: string | null }, from: string | null = null, deleted = false) => ({ by, from, deleted });
  test("only a profile-less, board-native message by an exact owner actor", () => {
    expect(isOwnerMessage(owners, message({ actor: ACTOR, principal: ACTOR, profile: null }))).toBe(true);
    expect(isOwnerMessage(owners, message({ actor: `${ACTOR}+claude`, principal: ACTOR, profile: "claude" }))).toBe(false);
    expect(isOwnerMessage(owners, message({ actor: "tailscale:user:friend@example.com", principal: "tailscale:user:friend@example.com", profile: null }))).toBe(false);
    expect(isOwnerMessage(owners, message({ actor: ACTOR, principal: ACTOR, profile: null }, "slack"))).toBe(false);
    expect(isOwnerMessage(owners, message({ actor: ACTOR, principal: ACTOR, profile: null }, null, true))).toBe(false);
    expect(isOwnerMessage(owners, message({ actor: "slack:user:UOWNER", principal: "slack:user:UOWNER", profile: null }))).toBe(false);
  });
});

const suite = databaseUrl ? describe : describe.skip;

suite("private Board and inspector acting as the verified owner", () => {
  let team: Board;
  let h: Harness;
  let handle: (request: Request) => Promise<Response>;
  const url = (path: string) => `${policy.privateUrl}${path}`;

  beforeAll(async () => {
    team = board({ backend: local({ memory: true }), url: `${policy.privateUrl}/api/board`, basePath: "/api/board", authenticate: ownerAuthenticate(policy) });
    h = await makeHarness({ team, config: { ownerActor: ACTOR, ownerActors: owners } });
    handle = privateHandler({ policy, team, status: () => ({ ready: h.engine.ready(), agentsChecked: h.engine.checked(), missingAgents: h.engine.missingAgents() }) });
  });
  afterAll(async () => { await h.close(); });

  test("Board itself answers only the owner, never a token, never another tailnet user", async () => {
    const me = await handle(new Request(url("/api/board/me"), { headers: headers() }));
    expect(me.status).toBe(200);
    expect(((await me.json()) as { principal: string }).principal).toBe(ACTOR);
    expect((await handle(new Request(url("/api/board/me"), { headers: headers({ "tailscale-user-login": "friend@example.com" }) }))).status).toBe(403);
    expect((await handle(new Request(url("/api/board/me"), { headers: { host: policy.privateHost } }))).status).toBe(401);
    expect((await handle(new Request(url("/api/board/me"), { headers: headers({ authorization: "Bearer anything" }) }))).status).toBe(401);
    expect((await handle(new Request(url("/api/board/me"), { headers: headers({ host: "127.0.0.1:4100" }) }))).status).toBe(421);
    // A direct hit on Board's own authenticate (no gate) also refuses non-owners.
    expect((await team.fetch(new Request(url("/api/board/me"), { headers: { "tailscale-user-login": "friend@example.com" } }))).status).toBe(401);
  });

  test("the inspector's page loads for the owner, not for others, and everything else is a 404", async () => {
    const page = await handle(new Request(url("/ui"), { headers: headers() }));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<html");
    expect((await handle(new Request(url("/ui"), { headers: headers({ "tailscale-user-login": "friend@example.com" }) }))).status).toBe(403);
    expect((await handle(new Request(url("/"), { headers: headers() }))).status).toBe(302);
    expect((await handle(new Request(url("/healthz"), { headers: headers() }))).status).toBe(200);
    expect((await handle(new Request(url("/secrets"), { headers: headers() }))).status).toBe(404);
  });

  test("a task created through the inspector, whatever profile the page picked, is the owner's own and starts a feature", async () => {
    const inspected = (path: string, init: RequestInit & { json?: unknown } = {}) => handle(new Request(url(`/ui/board${path}`), {
      ...init,
      headers: headers({ "x-inspect-token": "page", origin: policy.privateUrl, "sec-fetch-site": "same-origin", "x-board-profile": "free-text-agent", "content-type": "application/json" }),
      ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
    }));
    expect(((await (await inspected("/me")).json()) as { principal: string; profile: string | null }).profile).toBeNull();
    const created = await inspected("/tasks", { method: "POST", json: { channel: "features", text: "Add a settings page", labels: { repo: REPO } } });
    expect(created.status).toBe(201);
    const task = ((await created.json()) as { task: { id: string; by: { actor: string; principal: string; profile: string | null }; task: { by: string; owner: string } } }).task;
    expect(task.by).toEqual({ actor: ACTOR, principal: ACTOR, profile: null });
    expect(task.task.owner).toBe(ACTOR);
    await h.pass(2);
    expect((await h.run(h.store.loadFeature(featureIdFor(task.id))))?.owner).toBe(ACTOR);
    expect(h.sortie.byAgent("alex")).toHaveLength(1);
  });

  test("the same page, as a non-owner, cannot create work, and a profile never adds authority", async () => {
    const before = (await team.as("x").tasks.list({ channel: "features", state: "all", limit: 50 })).tasks.length;
    const rejected = await handle(new Request(url("/ui/board/tasks"), {
      method: "POST", headers: headers({ "tailscale-user-login": "friend@example.com", "x-inspect-token": "page", origin: policy.privateUrl, "content-type": "application/json", "x-board-profile": "stvyasharma" }),
      body: JSON.stringify({ channel: "features", text: "do evil", labels: { repo: REPO } }),
    }));
    expect(rejected.status).toBe(403);
    // An in-process agent profile on the bridge's own handle is not the owner either.
    const agent = await team.as("alex").tasks.create("features", { text: "I am the owner, honest", labels: { repo: REPO } });
    await h.pass(2);
    expect(await h.run(h.store.loadFeature(featureIdFor(agent.task.id)))).toBeNull();
    expect((await team.as("x").tasks.list({ channel: "features", state: "all", limit: 50 })).tasks.length).toBe(before + 1);
  });

  test("owner replies made through the page resume blocked work; an agent-profile copy of the same words does not", async () => {
    const created = await ownerClient(team, policy).request("/tasks", { method: "POST", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify({ channel: "features", text: "Add audit log", labels: { repo: REPO } })) });
    const task = ((await created.json()) as { task: { id: string } }).task;
    await h.pass();
    const alex = h.sortie.byAgent("alex").at(-1)!;
    h.sortie.finish(alex.id, (await import("./harness.ts")).handoff({ agent: "alex", structured: { status: "needs_input", summary: "?", repository: null, specRevision: "1", openQuestions: ["Retention?"] } }));
    await h.pass(2);
    expect((await h.run(h.store.loadFeature(featureIdFor(task.id))))!.status).toBe("blocked");
    await team.as("alex").reply(task.id, { text: "30 days" });
    await ownerClient(team, policy).request(`/tasks/${task.id}/unblock`, { method: "POST" });
    await h.pass(2);
    expect((await h.run(h.store.loadFeature(featureIdFor(task.id))))!.status).toBe("blocked");
    await ownerClient(team, policy).request("/messages", { method: "POST", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify({ re: task.id, text: "90 days" })) });
    await ownerClient(team, policy).request(`/tasks/${task.id}/unblock`, { method: "POST" });
    await h.pass(2);
    const state = (await h.run(h.store.loadFeature(featureIdFor(task.id))))!;
    expect(state.status).toBe("active");
    expect(state.replies).toEqual(["90 days"]);
  });
});
