import { describe, expect, test } from "bun:test";
import { Crypto, TenantTokens } from "@sortie/core";
import type { InboundEvent, Integration, LinearSettings } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { LinearIntegration, layerLinear } from "../src/index.ts";
import { fakeHttp, json } from "./FakeHttp.ts";
import type { Captured, Handler } from "./FakeHttp.ts";

const WEBHOOK_SECRET = "whsec_test";

const settings: LinearSettings = {
  clientId: "client-1",
  clientSecret: Redacted.make("client-secret"),
  webhookSecret: Redacted.make(WEBHOOK_SECRET),
  apiUrl: "http://linear.test",
  authorizeUrl: "http://linear.test/oauth/authorize",
};

const tokensLayer = Layer.succeed(TenantTokens)({
  accessToken: (source, tenantId) => Effect.succeed(`tok-${source}-${tenantId}`),
});

const ok: Handler = (req) => {
  const { query } = JSON.parse(req.body) as { query: string };
  if (query.includes("agentActivityCreate")) return json({ data: { agentActivityCreate: { success: true } } });
  if (query.includes("agentSessionUpdate")) return json({ data: { agentSessionUpdate: { success: true } } });
  return json({ data: null, errors: [{ message: "unknown op" }] });
};

const run = <A, E>(f: (linear: Integration) => Effect.Effect<A, E>, handler: Handler = ok) => {
  const http = fakeHttp(handler);
  const program = Effect.gen(function* () {
    const linear = yield* LinearIntegration;
    return yield* f(linear);
  }).pipe(Effect.provide(layerLinear(settings).pipe(Layer.provide(Layer.merge(http.layer, tokensLayer)))));
  return { http, result: Effect.runPromise(Effect.result(program)) };
};

const runOk = async <A, E>(f: (linear: Integration) => Effect.Effect<A, E>, handler?: Handler) => {
  const { http, result } = run(f, handler);
  const r = await result;
  if (r._tag === "Failure") throw new Error(`unexpected failure: ${JSON.stringify(r.failure)}`);
  return { value: r.success, requests: http.requests };
};

const runErr = async <A, E>(f: (linear: Integration) => Effect.Effect<A, E>, handler?: Handler) => {
  const { result } = run(f, handler);
  const r = await result;
  if (r._tag === "Success") throw new Error("expected failure");
  return r.failure;
};

const webhook = async (payload: unknown, options: { secret?: string; signature?: string } = {}) => {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const signature =
    options.signature ?? (await Effect.runPromise(Crypto.hmacSha256Hex(options.secret ?? WEBHOOK_SECRET, body)));
  return {
    method: "POST",
    url: new URL("http://worker.test/hooks/linear"),
    headers: new Headers({
      "content-type": "application/json",
      "linear-signature": signature,
      "linear-delivery": "d-1",
      "linear-event": "AgentSessionEvent",
    }),
    body,
  };
};

const creator = { id: "user-1", name: "Ada", email: "ada@example.com", avatarUrl: null, url: "https://linear.app/u/ada" };

const createdEvent = (overrides: Record<string, unknown> = {}) => ({
  type: "AgentSessionEvent",
  action: "created",
  organizationId: "org-1",
  appUserId: "app-1",
  oauthClientId: "oc-1",
  webhookId: "wh-1",
  webhookTimestamp: Date.now(),
  createdAt: new Date().toISOString(),
  promptContext: "<issue>Fix the bug</issue>",
  agentSession: {
    id: "sess-1",
    status: "pending",
    issueId: "issue-1",
    issue: {
      id: "issue-1",
      identifier: "ENG-42",
      title: "Fix the bug",
      description: "It is broken",
      url: "https://linear.app/acme/issue/ENG-42",
      team: { id: "team-1", key: "ENG", name: "Engineering" },
      teamId: "team-1",
    },
    comment: null,
    creator,
    url: "https://linear.app/acme/agent/sess-1",
  },
  ...overrides,
});

const promptedEvent = (agentActivity: unknown) => ({
  ...createdEvent({ action: "prompted", promptContext: undefined }),
  agentActivity,
});

const decode = async (payload: unknown, options?: { secret?: string; signature?: string }) => {
  const request = await webhook(payload, options);
  return runErr((l) => l.decode(request));
};

const decodeOk = async (payload: unknown, handler?: Handler): Promise<ReadonlyArray<InboundEvent>> => {
  const request = await webhook(payload);
  return (await runOk((l) => l.decode(request), handler)).value;
};

/** Answers `ISSUE_LABELS_QUERY` with `names`. */
const labelsHandler =
  (names: ReadonlyArray<string>): Handler =>
  (req) => {
    const { query } = JSON.parse(req.body) as { query: string };
    if (query.includes("IssueLabels")) {
      return json({ data: { issue: { labels: { nodes: names.map((name) => ({ name })) } } } });
    }
    return ok(req);
  };

describe("webhook verification", () => {
  test("accepts a valid signature", async () => {
    const events = await decodeOk(createdEvent());
    expect(events).toHaveLength(1);
  });

  test("rejects a bad signature", async () => {
    const err = await decode(createdEvent(), { secret: "wrong" });
    expect(err).toMatchObject({ _tag: "InvalidWebhook", reason: "bad signature" });
  });

  test("rejects a missing signature", async () => {
    const request = await webhook(createdEvent());
    request.headers.delete("linear-signature");
    const err = await runErr((l) => l.decode(request));
    expect(err).toMatchObject({ _tag: "InvalidWebhook" });
  });

  test("rejects stale and future timestamps", async () => {
    expect(await decode(createdEvent({ webhookTimestamp: Date.now() - 61_000 }))).toMatchObject({
      _tag: "InvalidWebhook",
    });
    expect(await decode(createdEvent({ webhookTimestamp: Date.now() + 61_000 }))).toMatchObject({
      _tag: "InvalidWebhook",
    });
    expect(await decodeOk(createdEvent({ webhookTimestamp: Date.now() - 30_000 }))).toHaveLength(1);
  });

  test("rejects invalid JSON", async () => {
    expect(await decode("{not json")).toMatchObject({ _tag: "InvalidWebhook" });
  });

  test("ignores other event types and actions", async () => {
    expect(await decodeOk({ type: "Issue", action: "create", webhookTimestamp: Date.now(), data: {} })).toEqual([]);
    expect(await decodeOk(createdEvent({ action: "updated" }))).toEqual([]);
  });
});

describe("webhook decoding", () => {
  test("created → SessionStarted without any network call (webhook deadline)", async () => {
    const http = fakeHttp(labelsHandler(["backend"]));
    const request = await webhook(createdEvent());
    const r = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          return yield* (yield* LinearIntegration).decode(request);
        }).pipe(Effect.provide(layerLinear(settings).pipe(Layer.provide(Layer.merge(http.layer, tokensLayer))))),
      ),
    );
    if (r._tag === "Failure") throw new Error("decode failed");
    expect(http.requests).toHaveLength(0);
    expect(r.success[0]).toEqual({
      _tag: "SessionStarted",
      source: "linear",
      tenantId: "org-1",
      externalSessionId: "sess-1",
      requester: { id: "user-1", name: "Ada", email: "ada@example.com" },
      task: {
        title: "Fix the bug",
        body: "<issue>Fix the bug</issue>",
        url: "https://linear.app/acme/issue/ENG-42",
        identifier: "ENG-42",
      },
      hints: { team: "ENG" },
      meta: { issueId: "issue-1" },
    });
  });

  test("enrich fetches labels over GraphQL into routing hints", async () => {
    const http = fakeHttp(labelsHandler(["backend", "repo:acme/api"]));
    const [decoded] = await decodeOk(createdEvent());
    if (decoded?._tag !== "SessionStarted") throw new Error("expected SessionStarted");
    const enriched = await Effect.runPromise(
      Effect.gen(function* () {
        const linear = yield* LinearIntegration;
        return yield* linear.enrich!(decoded);
      }).pipe(Effect.provide(layerLinear(settings).pipe(Layer.provide(Layer.merge(http.layer, tokensLayer))))),
    );
    expect(http.requests).toHaveLength(1);
    expect(http.requests[0]!.headers["authorization"]).toBe("Bearer tok-linear-org-1");
    expect(JSON.parse(http.requests[0]!.body)).toMatchObject({ variables: { id: "issue-1" } });
    expect(enriched.hints).toEqual({ team: "ENG", labels: ["backend", "repo:acme/api"] });
  });

  test("created with minimal payload and null creator", async () => {
    const [event] = await decodeOk(
      createdEvent({
        promptContext: undefined,
        agentSession: { id: "sess-2", creator: null, issue: null },
      }),
    );
    expect(event).toEqual({
      _tag: "SessionStarted",
      source: "linear",
      tenantId: "org-1",
      externalSessionId: "sess-2",
      requester: { id: "unknown" },
      task: { title: "Linear agent session", body: "" },
      hints: {},
      meta: {},
    });
  });

  test("created falls back to issue description", async () => {
    const [event] = await decodeOk(createdEvent({ promptContext: null }));
    expect(event).toMatchObject({ task: { body: "It is broken" }, hints: { team: "ENG" } });
  });

  const enrichWith = async (handler: Handler) => {
    const http = fakeHttp(handler);
    const [decoded] = await decodeOk(createdEvent());
    if (decoded?._tag !== "SessionStarted") throw new Error("expected SessionStarted");
    return Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* LinearIntegration).enrich!(decoded);
      }).pipe(Effect.provide(layerLinear(settings).pipe(Layer.provide(Layer.merge(http.layer, tokensLayer))))),
    );
  };

  test("enrich failure is ignored (best effort)", async () => {
    const event = await enrichWith(() => json({ errors: [{ message: "boom" }] }, 500));
    expect(event.hints).toEqual({ team: "ENG" });
  });

  test("enrich with no labels leaves hints alone", async () => {
    const event = await enrichWith(labelsHandler([]));
    expect(event.hints).toEqual({ team: "ENG" });
  });

  test("prompted → UserPrompted (content.body, activity user)", async () => {
    const [event] = await decodeOk(
      promptedEvent({ id: "act-1", content: { type: "prompt", body: "please also add tests" }, userId: "user-2" }),
    );
    expect(event).toEqual({
      _tag: "UserPrompted",
      source: "linear",
      tenantId: "org-1",
      externalSessionId: "sess-1",
      author: { id: "user-2" },
      body: "please also add tests",
    });
  });

  test("prompted falls back to the session creator", async () => {
    const [event] = await decodeOk(promptedEvent({ id: "act-1", content: { type: "prompt", body: "more" } }));
    expect(event).toMatchObject({
      _tag: "UserPrompted",
      author: { id: "user-1", name: "Ada" },
      body: "more",
    });
  });

  test("prompted with stop signal → StopRequested", async () => {
    const [event] = await decodeOk(promptedEvent({ id: "act-1", signal: "stop", content: { type: "prompt", body: "" } }));
    expect(event).toEqual({
      _tag: "StopRequested",
      source: "linear",
      tenantId: "org-1",
      externalSessionId: "sess-1",
    });
  });
});

const ctx = { source: "linear", tenantId: "org-1", externalSessionId: "sess-1", meta: {} };

const graphqlCall = (req: Captured | undefined) => {
  if (!req) throw new Error("no request captured");
  return JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
};

describe("reporter", () => {
  test("acknowledge posts a thought with the tenant token", async () => {
    const [started] = await decodeOk(createdEvent());
    if (started?._tag !== "SessionStarted") throw new Error("expected SessionStarted");
    const { requests } = await runOk((l) => l.acknowledge(started));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("http://linear.test/graphql");
    expect(requests[0]?.headers["authorization"]).toBe("Bearer tok-linear-org-1");
    const call = graphqlCall(requests[0]);
    expect(call.query).toContain("agentActivityCreate");
    expect(call.variables).toEqual({
      input: { agentSessionId: "sess-1", content: { type: "thought", body: "Starting a sandbox for this task…" } },
    });
  });

  test("activity payloads", async () => {
    const { requests } = await runOk((l) => {
      const r = l.reporter(ctx);
      return Effect.all([
        r.thought("thinking", { ephemeral: true }),
        r.thought("durable"),
        r.action("Edit", "src/a.ts", "ok"),
        r.action("Bash", "ls"),
        r.response("done"),
        r.error("boom"),
      ]);
    });
    const inputs = requests.map((r) => graphqlCall(r).variables["input"]);
    expect(inputs).toEqual([
      { agentSessionId: "sess-1", content: { type: "thought", body: "thinking" }, ephemeral: true },
      { agentSessionId: "sess-1", content: { type: "thought", body: "durable" } },
      { agentSessionId: "sess-1", content: { type: "action", action: "Edit", parameter: "src/a.ts", result: "ok" } },
      { agentSessionId: "sess-1", content: { type: "action", action: "Bash", parameter: "ls" } },
      { agentSessionId: "sess-1", content: { type: "response", body: "done" } },
      { agentSessionId: "sess-1", content: { type: "error", body: "boom" } },
    ]);
  });

  test("requestAuth posts an auth elicitation", async () => {
    const { requests } = await runOk((l) =>
      l.reporter(ctx).requestAuth({
        url: "https://worker.test/settings?t=abc",
        providerName: "Anthropic",
        body: "Add an API key",
        userId: "user-1",
      }),
    );
    expect(graphqlCall(requests[0]).variables["input"]).toEqual({
      agentSessionId: "sess-1",
      content: { type: "elicitation", body: "Add an API key" },
      signal: "auth",
      signalMetadata: { url: "https://worker.test/settings?t=abc", providerName: "Anthropic", userId: "user-1" },
    });
  });

  test("addLink updates the session external urls", async () => {
    const { requests } = await runOk((l) =>
      l.reporter(ctx).addLink({ label: "PR #1", url: "https://github.com/acme/api/pull/1" }),
    );
    const call = graphqlCall(requests[0]);
    expect(call.query).toContain("agentSessionUpdate");
    expect(call.variables).toEqual({
      id: "sess-1",
      input: { addedExternalUrls: [{ label: "PR #1", url: "https://github.com/acme/api/pull/1" }] },
    });
  });

  test("GraphQL errors become IntegrationError", async () => {
    const err = await runErr(
      (l) => l.reporter(ctx).response("x"),
      () => json({ data: null, errors: [{ message: "Entity not found" }] }),
    );
    expect(err).toMatchObject({ _tag: "IntegrationError", integration: "linear" });
    expect((err as { message: string }).message).toContain("Entity not found");
  });

  test("HTTP errors become IntegrationError", async () => {
    const err = await runErr(
      (l) => l.reporter(ctx).response("x"),
      () => new Response("nope", { status: 500 }),
    );
    expect(err).toMatchObject({ _tag: "IntegrationError" });
  });
});

describe("install", () => {
  test("authorizeUrl", async () => {
    const { value } = await runOk((l) =>
      Effect.succeed(l.install?.authorizeUrl({ redirectUri: "https://worker.test/cb", state: "st" })),
    );
    const url = new URL(value ?? "");
    expect(url.origin + url.pathname).toBe("http://linear.test/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "client-1",
      redirect_uri: "https://worker.test/cb",
      response_type: "code",
      scope: "read,write,app:assignable,app:mentionable",
      actor: "app",
      state: "st",
      prompt: "consent",
    });
  });

  const oauthHandler: Handler = (req) => {
    if (req.url.endsWith("/oauth/token")) {
      return json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, scope: "read write", token_type: "Bearer" });
    }
    return json({ data: { viewer: { id: "app-user" }, organization: { id: "org-9", name: "Acme" } } });
  };

  test("complete exchanges the code and looks up the organization", async () => {
    const before = Date.now();
    const { value, requests } = await runOk((l) => {
      if (!l.install) return Effect.die("no install");
      return l.install.complete({ redirectUri: "https://worker.test/cb", code: "code-1" });
    }, oauthHandler);
    expect(value.tenantId).toBe("org-9");
    expect(value.tenantName).toBe("Acme");
    expect(value.grant).toMatchObject({ accessToken: "at-1", refreshToken: "rt-1", scope: "read write" });
    expect(value.grant.expiresAt).toBeGreaterThanOrEqual(before + 3600_000);
    expect(value.grant.expiresAt).toBeLessThanOrEqual(Date.now() + 3600_000);

    const [tokenReq, gqlReq] = requests;
    expect(tokenReq?.method).toBe("POST");
    expect(tokenReq?.headers["content-type"]).toContain("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(tokenReq?.body))).toEqual({
      grant_type: "authorization_code",
      code: "code-1",
      redirect_uri: "https://worker.test/cb",
      client_id: "client-1",
      client_secret: "client-secret",
    });
    expect(gqlReq?.headers["authorization"]).toBe("Bearer at-1");
    expect(graphqlCall(gqlReq).query).toContain("organization");
  });

  test("complete fails on a token error", async () => {
    const err = await runErr(
      (l) => (l.install ? l.install.complete({ redirectUri: "r", code: "bad" }) : Effect.die("no install")),
      () => json({ error: "invalid_grant" }, 400),
    );
    expect(err).toMatchObject({ _tag: "IntegrationError" });
  });

  test("refresh uses the refresh_token grant", async () => {
    const { value, requests } = await runOk(
      (l) => (l.install ? l.install.refresh("rt-old") : Effect.die("no install")),
      () => json({ access_token: "at-2", expires_in: 60 }),
    );
    expect(value).toMatchObject({ accessToken: "at-2", refreshToken: "rt-old" });
    expect(Object.fromEntries(new URLSearchParams(requests[0]?.body))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt-old",
      client_id: "client-1",
      client_secret: "client-secret",
    });
  });
});
