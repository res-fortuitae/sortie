import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { Crypto } from "@sortie/core";
import {
  buildAgentSessionEvent,
  git,
  LONG_TURN_TRIGGER,
  SCRIPTED_BASH_INPUT,
  SCRIPTED_LONG_BASH_INPUT,
  scriptedSleepBashInput,
  SCRIPTED_FINAL_TEXT,
  signedAgentSessionEvent,
  signLinearWebhook,
  startFakeAnthropic,
  startFakeGitHub,
  startFakeLinear,
  type FakeAnthropic,
  type FakeGitHub,
  type FakeLinear,
} from "../src/index.ts";

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

// ---------------------------------------------------------------------------
describe("fake linear", () => {
  let linear: FakeLinear;
  beforeAll(() => {
    linear = startFakeLinear({ port: 0, hostname: "127.0.0.1" });
  });
  afterAll(() => linear.stop());

  test("records agentActivityCreate and answers Linear-shaped data", async () => {
    const response = await post(
      `${linear.url}/graphql`,
      {
        query: "mutation AgentActivityCreate($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }",
        variables: {
          input: {
            agentSessionId: "sess_1",
            content: { type: "thought", body: "Thinking…" },
            ephemeral: true,
            signal: "auth",
            signalMetadata: { url: "https://x" },
          },
        },
      },
      { authorization: "Bearer lin_token" },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { agentActivityCreate: { success: boolean; agentActivity: { id: string } } } };
    expect(body.data.agentActivityCreate.success).toBe(true);
    expect(body.data.agentActivityCreate.agentActivity.id).toStartWith("activity_");

    await post(
      `${linear.url}/graphql`,
      { query: "mutation { agentActivityCreate(input: $input) { success } }", variables: { input: { agentSessionId: "sess_2", content: { type: "response", body: "x" } } } },
      { authorization: "Bearer lin_token" },
    );

    const activities = (await (await fetch(`${linear.url}/__fake/activities?sessionId=sess_1`)).json()) as Array<Record<string, unknown>>;
    expect(activities.length).toBe(1);
    expect(activities[0]).toMatchObject({
      sessionId: "sess_1",
      content: { type: "thought", body: "Thinking…" },
      ephemeral: true,
      signal: "auth",
      signalMetadata: { url: "https://x" },
    });
  });

  test("issue labels query serves state.issueLabels", async () => {
    linear.state.issueLabels.set("issue_1", ["env:web", "bug"]);
    const query = "query IssueLabels($id: String!) { issue(id: $id) { labels { nodes { name } } } }";
    const known = await post(`${linear.url}/graphql`, { query, variables: { id: "issue_1" } }, { authorization: "Bearer t" });
    expect(await known.json()).toMatchObject({
      data: { issue: { labels: { nodes: [{ name: "env:web" }, { name: "bug" }] } } },
    });
    const unknown = await post(`${linear.url}/graphql`, { query, variables: { id: "nope" } }, { authorization: "Bearer t" });
    expect(await unknown.json()).toMatchObject({ data: { issue: { labels: { nodes: [] } } } });
  });

  test("agentSessionUpdate, viewer/organization, auth required", async () => {
    const update = await post(
      `${linear.url}/graphql`,
      {
        query: "mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) { agentSessionUpdate(id: $id, input: $input) { success } }",
        variables: { id: "sess_1", input: { addedExternalUrls: [{ label: "PR", url: "http://pr" }] } },
      },
      { authorization: "Bearer t" },
    );
    expect(((await update.json()) as { data: { agentSessionUpdate: { success: boolean } } }).data.agentSessionUpdate.success).toBe(true);
    expect(linear.state.sessionUpdates[0]?.sessionId).toBe("sess_1");

    const viewer = await post(`${linear.url}/graphql`, { query: "query { viewer { id } organization { id name } }" }, { authorization: "Bearer t" });
    expect(await viewer.json()).toMatchObject({ data: { viewer: { id: "app_user_fake" }, organization: { id: "org_fake" } } });

    const anon = await post(`${linear.url}/graphql`, { query: "query { viewer { id } }" });
    expect(anon.status).toBe(401);
  });

  test("oauth authorize + token", async () => {
    const authorize = await fetch(
      `${linear.url}/oauth/authorize?client_id=c&redirect_uri=${encodeURIComponent("http://w/cb")}&state=xyz`,
      { redirect: "manual" },
    );
    expect(authorize.status).toBe(302);
    const location = new URL(authorize.headers.get("location")!);
    expect(location.searchParams.get("code")).toBe("fake-code");
    expect(location.searchParams.get("state")).toBe("xyz");

    const token = await fetch(`${linear.url}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: "fake-code", redirect_uri: "http://w/cb", client_id: "c", client_secret: "s" }),
    });
    const grant = (await token.json()) as { access_token: string; refresh_token: string; expires_in: number };
    expect(grant.access_token).toBeTruthy();
    expect(grant.refresh_token).toBeTruthy();
    expect(grant.expires_in).toBe(86400);

    const refreshed = await fetch(`${linear.url}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: grant.refresh_token }),
    });
    expect(refreshed.status).toBe(200);

    expect((await fetch(`${linear.url}/__fake/reset`, { method: "POST" })).status).toBe(200);
    expect(linear.state.activities.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe("linear webhook helper", () => {
  test("signature is hex HMAC-SHA256 of the raw body", async () => {
    const signed = await signedAgentSessionEvent("whsec", {
      action: "created",
      sessionId: "sess_9",
      organizationId: "org_fake",
      text: "Do it",
      team: "ENG",
      identifier: "ENG-7",
    });
    expect(signed.headers["linear-event"]).toBe("AgentSessionEvent");
    expect(signed.headers["linear-delivery"]).toBeTruthy();
    const ok = await Effect.runPromise(Crypto.verifyHmacSha256Hex("whsec", signed.body, signed.headers["linear-signature"]!));
    expect(ok).toBe(true);
    expect(signed.headers["linear-signature"]).toBe(await signLinearWebhook("whsec", signed.body));

    const payload = JSON.parse(signed.body) as ReturnType<typeof buildAgentSessionEvent>;
    expect(payload).toMatchObject({
      type: "AgentSessionEvent",
      action: "created",
      organizationId: "org_fake",
      agentSession: { id: "sess_9", issue: { identifier: "ENG-7", description: "Do it", team: { key: "ENG" } } },
    });
    expect(typeof payload.webhookTimestamp).toBe("number");
    expect(payload.promptContext).toContain("ENG-7");
  });

  test("stop is a prompted event with signal stop", () => {
    const stop = buildAgentSessionEvent({ action: "stop", sessionId: "s", organizationId: "o" });
    expect(stop.action).toBe("prompted");
    expect(stop.agentActivity?.signal).toBe("stop");
    const prompted = buildAgentSessionEvent({ action: "prompted", sessionId: "s", organizationId: "o", text: "more" });
    expect(prompted.agentActivity?.content.body).toBe("more");
    expect(prompted.agentActivity?.signal).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
describe("fake github", () => {
  let github: FakeGitHub;
  let dataDir: string;
  let work: string;
  const fakeJwt = "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxIn0.c2ln";

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "fake-github-test-"));
    work = mkdtempSync(join(tmpdir(), "fake-github-work-"));
    github = startFakeGitHub({ port: 0, hostname: "127.0.0.1", dataDir });
    await github.ready;
  });
  afterAll(async () => {
    await github.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });

  const installationToken = async () => {
    const inst = await fetch(`${github.url}/repos/acme/sample/installation`, { headers: { authorization: `Bearer ${fakeJwt}` } });
    expect(inst.status).toBe(200);
    const { id } = (await inst.json()) as { id: number };
    const issued = await post(
      `${github.url}/app/installations/${id}/access_tokens`,
      { repositories: ["sample"], permissions: { contents: "write", pull_requests: "write" } },
      { authorization: `Bearer ${fakeJwt}` },
    );
    expect(issued.status).toBe(201);
    return (await issued.json()) as { token: string; expires_at: string };
  };

  test("installation tokens, bot user, unknown repo", async () => {
    const { token, expires_at } = await installationToken();
    expect(token).toStartWith("ghs_fake_");
    expect(token.length).toBeGreaterThan(500);
    expect(Date.parse(expires_at)).toBeGreaterThan(Date.now());

    const bot = await fetch(`${github.url}/users/${encodeURIComponent("my-app[bot]")}`);
    expect(await bot.json()).toMatchObject({ login: "my-app[bot]", type: "Bot" });

    const missing = await fetch(`${github.url}/repos/acme/nope/installation`, { headers: { authorization: `Bearer ${fakeJwt}` } });
    expect(missing.status).toBe(404);
    const anon = await fetch(`${github.url}/repos/acme/sample/installation`);
    expect(anon.status).toBe(401);
  });

  test("user OAuth flow and /user", async () => {
    const authorize = await fetch(
      `${github.url}/login/oauth/authorize?client_id=c&redirect_uri=${encodeURIComponent("http://w/cb")}&state=st`,
      { redirect: "manual" },
    );
    expect(authorize.status).toBe(302);
    const code = new URL(authorize.headers.get("location")!).searchParams.get("code")!;
    const exchange = await fetch(`${github.url}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: "c", client_secret: "s", code, redirect_uri: "http://w/cb" }),
    });
    const grant = (await exchange.json()) as { access_token: string; refresh_token: string; expires_in: number };
    expect(grant.access_token).toStartWith("ghu_fake_");
    expect(grant.expires_in).toBe(28800);

    const reused = await fetch(`${github.url}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: "c", client_secret: "s", code }),
    });
    expect(reused.status).toBe(200);
    expect(await reused.json()).toMatchObject({ error: "bad_verification_code" });

    const user = await fetch(`${github.url}/user`, { headers: { authorization: `Bearer ${grant.access_token}` } });
    expect(await user.json()).toMatchObject({ id: 1001, login: "octo-fake" });
  });

  test("clone + push a branch through smart-HTTP, then open a PR", async () => {
    const { token } = await installationToken();
    const remote = `${github.url.replace("http://", `http://x-access-token:${token}@`)}/acme/sample.git`;

    const denied = await git(["ls-remote", `${github.url}/acme/sample.git`]);
    expect(denied.exitCode).not.toBe(0);

    const clone = await git(["clone", remote, join(work, "sample")]);
    expect(clone.stderr).not.toContain("fatal");
    expect(clone.exitCode).toBe(0);
    const repo = join(work, "sample");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toContain("acme/sample");

    await git(["checkout", "-b", "agent/eng-1"], { cwd: repo });
    writeFileSync(join(repo, "AGENT_CHANGES.md"), "a change\n");
    await git(["add", "-A"], { cwd: repo });
    const commit = await git(["-c", "user.name=Agent", "-c", "user.email=a@b.c", "-c", "commit.gpgsign=false", "commit", "-m", "Agent change"], {
      cwd: repo,
    });
    expect(commit.exitCode).toBe(0);
    const head = (await git(["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();

    const push = await git(["push", "origin", "agent/eng-1"], { cwd: repo });
    expect(push.stderr).not.toContain("fatal");
    expect(push.exitCode).toBe(0);

    const refs = (await (await fetch(`${github.url}/__fake/refs/acme/sample`)).json()) as Record<string, string>;
    expect(refs["agent/eng-1"]).toBe(head);
    expect(refs["main"]).toBeTruthy();

    const auth = { authorization: `Bearer ${token}` };
    const none = await fetch(`${github.url}/repos/acme/sample/pulls?head=acme:agent/eng-1&state=open`, { headers: auth });
    expect(await none.json()).toEqual([]);
    const created = await post(
      `${github.url}/repos/acme/sample/pulls`,
      { title: "ENG-1", head: "agent/eng-1", base: "main", body: "Body", draft: true },
      auth,
    );
    expect(created.status).toBe(201);
    const pr = (await created.json()) as { number: number; html_url: string };
    expect(pr.html_url).toBe(`${github.url}/acme/sample/pull/1`);
    const dup = await post(`${github.url}/repos/acme/sample/pulls`, { title: "x", head: "agent/eng-1", base: "main" }, auth);
    expect(dup.status).toBe(422);
    const found = (await (await fetch(`${github.url}/repos/acme/sample/pulls?head=acme:agent/eng-1&state=open`, { headers: auth })).json()) as unknown[];
    expect(found.length).toBe(1);
    const pulls = (await (await fetch(`${github.url}/__fake/pulls`)).json()) as unknown[];
    expect(pulls.length).toBe(1);

    // Concurrent creates get distinct numbers, and a concurrent duplicate is refused.
    for (const branch of ["agent/eng-2", "agent/eng-3"]) {
      expect((await git(["push", "origin", `HEAD:refs/heads/${branch}`], { cwd: repo })).exitCode).toBe(0);
    }
    const concurrent = await Promise.all(
      ["agent/eng-2", "agent/eng-3", "agent/eng-3"].map((head) =>
        post(`${github.url}/repos/acme/sample/pulls`, { title: head, head, base: "main" }, auth),
      ),
    );
    expect(concurrent.map((r) => r.status).sort()).toEqual([201, 201, 422]);
    const numbers = (await (await fetch(`${github.url}/__fake/pulls`)).json()) as Array<{ number: number }>;
    expect(new Set(numbers.map((p) => p.number)).size).toBe(numbers.length);
    expect(numbers.length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
interface SseEvent {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

const parseSse = (text: string): SseEvent[] =>
  text
    .split("\n\n")
    .filter((chunk) => chunk.trim())
    .map((chunk) => {
      const event = /^event: (.+)$/m.exec(chunk)?.[1] ?? "";
      const data = JSON.parse(/^data: (.+)$/m.exec(chunk)?.[1] ?? "{}") as Record<string, unknown>;
      return { event, data };
    });

/** Accumulate a stream the way the SDK does. */
const accumulate = (events: ReadonlyArray<SseEvent>) => {
  const blocks: Array<Record<string, unknown> & { partial?: string }> = [];
  let stopReason: unknown;
  for (const { event, data } of events) {
    if (event !== data["type"]) throw new Error(`event/type mismatch ${event}`);
    if (event === "content_block_start") blocks[data["index"] as number] = { ...(data["content_block"] as object) };
    if (event === "content_block_delta") {
      const block = blocks[data["index"] as number]!;
      const delta = data["delta"] as Record<string, string>;
      if (delta["type"] === "text_delta") block["text"] = `${block["text"] as string}${delta["text"]}`;
      if (delta["type"] === "input_json_delta") block.partial = `${block.partial ?? ""}${delta["partial_json"]}`;
    }
    if (event === "content_block_stop") {
      const block = blocks[data["index"] as number]!;
      if (block["type"] === "tool_use") {
        block["input"] = JSON.parse(block.partial || "{}");
        delete block.partial;
      }
    }
    if (event === "message_delta") stopReason = (data["delta"] as Record<string, unknown>)["stop_reason"];
  }
  return { blocks, stopReason, names: events.map((e) => e.event) };
};

describe("fake anthropic", () => {
  let anthropic: FakeAnthropic;
  beforeAll(() => {
    anthropic = startFakeAnthropic({ port: 0, hostname: "127.0.0.1" });
  });
  afterAll(() => anthropic.stop());

  const headers = { "x-api-key": "sess_token_abc", "anthropic-version": "2023-06-01" };
  const tools = [{ name: "Bash", description: "run", input_schema: { type: "object" } }, { name: "Read", input_schema: { type: "object" } }];

  test("streams a Bash tool_use, then the final text once a tool_result is present", async () => {
    const first = await post(
      `${anthropic.url}/v1/messages?beta=true`,
      { model: "claude-opus-5-5", max_tokens: 1024, stream: true, tools, messages: [{ role: "user", content: "Append a line" }] },
      headers,
    );
    expect(first.headers.get("content-type")).toContain("text/event-stream");
    const one = accumulate(parseSse(await first.text()));
    expect(one.names[0]).toBe("message_start");
    expect(one.names.at(-1)).toBe("message_stop");
    expect(one.names).toContain("message_delta");
    expect(one.stopReason).toBe("tool_use");
    const toolUse = one.blocks[0]!;
    expect(toolUse["type"]).toBe("tool_use");
    expect(toolUse["name"]).toBe("Bash");
    expect(toolUse["input"]).toEqual({ ...SCRIPTED_BASH_INPUT });

    const second = await post(
      `${anthropic.url}/v1/messages`,
      {
        model: "claude-opus-5-5",
        max_tokens: 1024,
        stream: true,
        tools,
        messages: [
          { role: "user", content: "Append a line" },
          { role: "assistant", content: [{ type: "tool_use", id: toolUse["id"], name: "Bash", input: toolUse["input"] }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse["id"], content: "?? AGENT_CHANGES.md" }] },
        ],
      },
      { authorization: "Bearer sess_token_def", "anthropic-version": "2023-06-01" },
    );
    const two = accumulate(parseSse(await second.text()));
    expect(two.stopReason).toBe("end_turn");
    expect(two.blocks[0]).toEqual({ type: "text", text: SCRIPTED_FINAL_TEXT, citations: null });

    const recorded = anthropic.state.requests;
    expect(recorded.map((r) => r.reply)).toEqual(["tool_use", "final_text"]);
    expect(recorded.map((r) => r.apiKey)).toEqual(["sess_token_abc", "sess_token_def"]);
  });

  test("non-streaming, no-tools, count_tokens, auth and 404", async () => {
    const plain = await post(
      `${anthropic.url}/v1/messages`,
      { model: "claude-haiku", max_tokens: 50, messages: [{ role: "user", content: "title?" }] },
      headers,
    );
    const message = (await plain.json()) as { type: string; content: Array<{ type: string; text: string }>; stop_reason: string; usage: { input_tokens: number; output_tokens: number } };
    expect(message.type).toBe("message");
    expect(message.content[0]?.type).toBe("text");
    expect(message.stop_reason).toBe("end_turn");
    expect(message.usage.input_tokens).toBeGreaterThan(0);
    expect(message.usage.output_tokens).toBeGreaterThan(0);

    const count = await post(`${anthropic.url}/v1/messages/count_tokens`, { model: "m", messages: [{ role: "user", content: "hello there" }] }, headers);
    expect(((await count.json()) as { input_tokens: number }).input_tokens).toBeGreaterThan(0);

    const anon = await post(`${anthropic.url}/v1/messages`, { model: "m", messages: [] });
    expect(anon.status).toBe(401);

    const missing = await fetch(`${anthropic.url}/v1/models`, { headers });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ type: "error", error: { type: "not_found_error" } });

    const list = (await (await fetch(`${anthropic.url}/__fake/requests`)).json()) as unknown[];
    expect(list.length).toBe(anthropic.state.requests.length);
  });

  test("the sleep trigger applies to the latest user message only", async () => {
    const first = await post(
      `${anthropic.url}/v1/messages`,
      { model: "claude-opus-5-5", max_tokens: 1024, stream: true, tools, messages: [{ role: "user", content: "Go [[fake:sleep:7]]" }] },
      headers,
    );
    const toolUse = accumulate(parseSse(await first.text())).blocks[0]!;
    expect(toolUse["input"]).toEqual({ ...scriptedSleepBashInput(7) });
    expect(String((toolUse["input"] as { command: string }).command)).toEndWith("&& sleep 7");
    const later = await post(
      `${anthropic.url}/v1/messages`,
      {
        model: "claude-opus-5-5",
        max_tokens: 1024,
        stream: true,
        tools,
        messages: [
          { role: "user", content: "Go [[fake:sleep:7]]" },
          { role: "assistant", content: [{ type: "text", text: "done" }] },
          { role: "user", content: [{ type: "text", text: "Now something else" }] },
        ],
      },
      headers,
    );
    expect(accumulate(parseSse(await later.text())).blocks[0]!["input"]).toEqual({ ...SCRIPTED_BASH_INPUT });
  });

  test("the long-turn trigger phrase scripts a Bash call that writes the change, then sleeps", async () => {
    const response = await post(
      `${anthropic.url}/v1/messages`,
      { model: "claude-opus-5-5", max_tokens: 1024, stream: true, tools, messages: [{ role: "user", content: `Work ${LONG_TURN_TRIGGER}` }] },
      headers,
    );
    const toolUse = accumulate(parseSse(await response.text())).blocks[0]!;
    expect(toolUse["input"]).toEqual({ ...SCRIPTED_LONG_BASH_INPUT });
    expect(String((toolUse["input"] as { command: string }).command)).toContain("AGENT_CHANGES.md");
  });
});
