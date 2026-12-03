import { describe, expect, test } from "bun:test";
import { RepositoryNotAllowed, SessionId, SortieClient, Signature, Unavailable } from "@sortie/client";
import { AgentName, CredentialVault, McpServerName, type SessionEventBody, sessionKey } from "@sortie/core";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { TENANT } from "../src/index.ts";
import { K1, K2, key, layerClient, NOW, raw, run, TestGateway, TestServer } from "./Harness.ts";

const agent = AgentName.make("reviewer");
const create = { agent: "reviewer", prompt: "Review the change" };
const post = (body: unknown = create, idempotencyKey = "task:1") =>
  raw("/v1/sessions", { body, headers: { "idempotency-key": idempotencyKey } });
const keyOf = (sessionId: string) => sessionKey({ source: "http", tenantId: TENANT, externalSessionId: sessionId });
const board = McpServerName.make("board");
const bearer = (value: string) => ({ bearer: Redacted.make(value), url: "https://board.example/mcp" });

describe("client against server", () => {
  test("the whole life of a session", () =>
    run(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const gateway = yield* TestGateway;
        expect((yield* client.agents).map((found) => String(found.name))).toEqual(["reviewer", "planner"]);

        const created = yield* client.create("task:1", {
          ...create,
          title: "T",
          repository: "acme/api",
          metadata: { boardTaskId: "t1" },
          callback: { url: "https://board.example/sortie?x=1", events: ["message"] },
        });
        expect(created).toEqual({
          sessionId: SessionId.make("ses_00000001"),
          status: "queued",
          agent,
          url: "/v1/sessions/ses_00000001",
          replayed: false,
        });
        const [request] = yield* Ref.get(gateway.creates);
        expect(request).toEqual({
          sessionKey: keyOf("ses_00000001"),
          agent,
          event: {
            _tag: "SessionStarted",
            source: "http",
            tenantId: TENANT,
            externalSessionId: "ses_00000001",
            requester: { id: "owner-1" },
            task: { title: "T", body: "Review the change" },
            hints: { agent: "reviewer", repository: "acme/api" },
            meta: { callbackUrl: "https://board.example/sortie?x=1", callbackEvents: '["message"]' },
            metadata: { boardTaskId: "t1" },
            depth: 0,
          },
        });

        expect((yield* client.get(created.sessionId)).status).toBe("queued");
        expect(yield* client.message(created.sessionId, { text: "more", messageId: "m1" })).toEqual({
          status: "queued",
          replayed: false,
        });
        expect(yield* client.stop(created.sessionId)).toEqual({ sessionId: created.sessionId, status: "stopping" });
        yield* gateway.setStatus(created.sessionId, "stopped");
        yield* TestClock.adjust(Duration.millis(1));
        expect(yield* client.stop(created.sessionId)).toMatchObject({ status: "stopped", handoff: null });
      }).pipe(Effect.provide(layerClient())),
    ));

  test("events are paged in their public form", () =>
    run(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const gateway = yield* TestGateway;
        const { sessionId } = yield* client.create("task:1", create);
        const bodies: ReadonlyArray<SessionEventBody> = [
          { _tag: "Thought", text: "hm", ephemeral: true },
          { _tag: "Link", label: "PR", url: "https://github.test/1" },
          { _tag: "Message", text: "done" },
        ];
        yield* Ref.set(
          gateway.events,
          bodies.map((body, i) => ({ sessionKey: keyOf(sessionId), seq: i + 1, at: NOW, body, metadata: { a: "b" } })),
        );
        const page = yield* client.events(sessionId, { after: 1, limit: 1 });
        expect(page).toMatchObject({
          firstSeq: 1,
          lastSeq: 3,
          events: [
            { sessionId, seq: 2, type: "link", metadata: { a: "b" }, data: { label: "PR", url: "https://github.test/1" } },
          ],
        });
        expect((yield* client.events(sessionId)).events).toHaveLength(3);
        const wire = yield* raw(`/v1/sessions/${sessionId}/events?after=2`);
        expect(wire.json).toMatchObject({ events: [{ seq: 3, at: "2026-12-03T10:00:00.000Z", type: "message" }] });
      }).pipe(Effect.provide(layerClient())),
    ));

  test("typed errors reach the client", () =>
    run(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const gateway = yield* TestGateway;
        const missing = SessionId.make("ses_nope");
        const unknown = yield* Effect.flip(client.create("k1", { ...create, agent: "nobody" }));
        expect(unknown).toMatchObject({ _tag: "unknown_agent", agent: "nobody", known: ["reviewer", "planner"] });
        expect((yield* Effect.flip(client.get(missing)))._tag).toBe("session_not_found");
        expect((yield* Effect.flip(client.stop(missing)))._tag).toBe("session_not_found");
        expect((yield* Effect.flip(client.events(missing)))._tag).toBe("session_not_found");
        expect((yield* Effect.flip(client.message(missing, { text: "x", messageId: "m" })))._tag).toBe(
          "session_not_found",
        );
        yield* Ref.set(gateway.failNext, new Unavailable({ message: "down", retryAfterSeconds: 30 }));
        expect(yield* Effect.flip(client.create("k2", create))).toMatchObject({
          _tag: "unavailable",
          retryAfterSeconds: 30,
        });
      }).pipe(Effect.provide(layerClient())),
    ));

  test("a wrong key is a typed error", () =>
    run(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        expect(yield* Effect.flip(client.agents)).toMatchObject({ _tag: "unauthenticated", reason: "mismatch" });
      }).pipe(Effect.provide(layerClient(key("k1", "wrong")))),
    ));
});

describe("status codes", () => {
  test("error bodies carry a code", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        const unknown = yield* post({ ...create, agent: "nobody" });
        expect(unknown.status).toBe(422);
        expect(unknown.json).toEqual({
          error: "unknown_agent",
          message: 'No agent named "nobody". Known: reviewer, planner.',
          agent: "nobody",
          known: ["reviewer", "planner"],
        });
        expect((yield* post(create, "k2")).status).toBe(202);
        expect((yield* raw("/v1/sessions/ses_nope")).status).toBe(404);

        yield* Ref.set(gateway.failNext, new Unavailable({ message: "down", retryAfterSeconds: 5 }));
        const down = yield* post(create, "k4");
        expect(down.status).toBe(503);
        expect(down.headers.get("retry-after")).toBe("5");

        yield* Ref.set(gateway.failNext, new RepositoryNotAllowed({ repository: "a/b", message: "no" }));
        expect((yield* post({ ...create, repository: "a/b" }, "k5")).status).toBe(422);
      }),
    ));

  test("malformed requests are 400 with paths and no values", () =>
    run(
      Effect.gen(function* () {
        const server = yield* TestServer;
        expect((yield* post("{nope")).status).toBe(400);
        const typed = yield* post({ agent: "reviewer", prompt: 4, mcp: { board: { bearer: { s: "hunter2" } } } });
        expect(typed.status).toBe(400);
        expect(typed.json).toMatchObject({ error: "malformed_request" });
        expect((yield* raw("/v1/sessions", { body: create })).status).toBe(400);
        expect((yield* raw("/v1/sessions/ses_1/events?after=-1")).status).toBe(400);
        expect((yield* raw("/v1/sessions/ses_1/events?limit=9999")).status).toBe(400);
        expect((yield* Ref.get(server.bodies)).join()).not.toContain("hunter2");
      }),
    ));

  test("an unauthenticated request learns nothing about its body", () =>
    run(
      Effect.gen(function* () {
        const bad = yield* raw("/v1/sessions", { body: "{nope", key: key("k1", "wrong") });
        expect(bad.status).toBe(401);
        expect(bad.json).toMatchObject({ error: "unauthenticated", reason: "mismatch" });
      }),
    ));

  test("a body over the limit is 413", () =>
    run(
      Effect.gen(function* () {
        const big = yield* post({ ...create, prompt: "x".repeat(1024 * 1024 + 1) });
        expect(big.status).toBe(413);
      }),
    ));

  test("only listed requesters", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        expect((yield* post(create, "k1")).status).toBe(202);
        const refused = yield* post({ ...create, requester: { id: "stranger" } }, "k2");
        expect(refused.status).toBe(403);
        expect(refused.json).toMatchObject({ error: "requester_not_allowed", requester: "stranger" });
        const message = yield* raw("/v1/sessions/ses_00000001/messages", {
          body: { text: "x", messageId: "m", author: { id: "stranger" } },
        });
        expect(message.status).toBe(403);
        expect(yield* Ref.get(gateway.creates)).toHaveLength(1);
      }),
      { httpUserIds: ["owner-1"] },
    ));
});

describe("signature", () => {
  const status = (tamper: Parameters<typeof raw>[1] & {}) =>
    raw("/v1/sessions/ses_1/messages?a=1", { body: { text: "hi", messageId: "m" }, ...tamper }).pipe(
      Effect.map(({ status, json }) => ({ status, json })),
    );
  const rejected = (reason: string) => ({ status: 401, json: expect.objectContaining({ reason }) });

  test("covers method, path, query and body", () =>
    run(
      Effect.gen(function* () {
        expect((yield* status({})).status).toBe(404);
        expect(yield* status({ tamper: (r) => (r.body = r.body.replace("hi", "ho")) })).toEqual(rejected("mismatch"));
        expect(yield* status({ tamper: (r) => (r.path = r.path.replace("ses_1", "ses_2")) })).toEqual(rejected("mismatch"));
        expect(yield* status({ tamper: (r) => (r.path = r.path.replace("a=1", "a=2")) })).toEqual(rejected("mismatch"));
        expect(yield* status({ tamper: (r) => (r.path = "/v1/sessions/ses_1/stop") })).toEqual(rejected("mismatch"));
        const moved = yield* raw("/v1/sessions/ses_1/stop", { method: "GET", tamper: (r) => (r.method = "POST") });
        expect(moved.json).toMatchObject({ reason: "mismatch" });
      }),
    ));

  test("every header is needed", () =>
    run(
      Effect.gen(function* () {
        for (const header of [Signature.TIMESTAMP_HEADER, Signature.KEY_ID_HEADER, Signature.SIGNATURE_HEADER]) {
          expect(yield* status({ tamper: (r) => delete r.headers[header] })).toEqual(rejected("missing"));
        }
        expect(yield* status({ tamper: (r) => (r.headers[Signature.TIMESTAMP_HEADER] = "-1") })).toEqual(rejected("missing"));
        expect(
          yield* status({ tamper: (r) => (r.headers[Signature.TIMESTAMP_HEADER] = String(NOW + 1)) }),
        ).toEqual(rejected("mismatch"));
      }),
    ));

  test("is accepted five minutes either way, and no longer", () =>
    run(
      Effect.gen(function* () {
        const { resend } = yield* raw("/v1/agents");
        const again = (at: number) =>
          TestClock.setTime(at).pipe(
            Effect.andThen(resend()),
            Effect.map((response) => response.status),
          );
        expect(yield* again(NOW + Signature.MAX_SKEW_MS)).toBe(200);
        expect(yield* again(NOW + Signature.MAX_SKEW_MS + 1)).toBe(401);
        expect(yield* again(NOW - Signature.MAX_SKEW_MS)).toBe(200);
        expect(yield* again(NOW - Signature.MAX_SKEW_MS - 1)).toBe(401);
      }),
    ));

  test("two live keys during a rotation, one after it", async () => {
    const both = Effect.gen(function* () {
      expect((yield* raw("/v1/agents", { key: K1 })).status).toBe(200);
      expect((yield* raw("/v1/agents", { key: K2 })).status).toBe(200);
      const crossed = yield* raw("/v1/agents", { key: key("k2", "secret-k1") });
      expect(crossed.json).toMatchObject({ reason: "mismatch" });
      // The same session and the same idempotency keys, whichever key signs.
      const first = yield* raw("/v1/sessions", { body: create, key: K1, headers: { "idempotency-key": "t" } });
      const second = yield* raw("/v1/sessions", { body: create, key: K2, headers: { "idempotency-key": "t" } });
      expect(second.json).toEqual(first.json);
      expect(second.headers.get("idempotent-replayed")).toBe("true");
    });
    await run(both, { keys: [K2, K1] });
    await run(
      Effect.gen(function* () {
        expect((yield* raw("/v1/agents", { key: K1 })).json).toMatchObject({ reason: "unknown_key" });
        expect((yield* raw("/v1/agents", { key: K2 })).status).toBe(200);
      }),
      { keys: [K2] },
    );
  });

  test("a captured stop cannot be replayed on a revived session", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        yield* post();
        const stop = yield* raw("/v1/sessions/ses_00000001/stop", { method: "POST", body: "" });
        expect(stop.status).toBe(202);
        yield* gateway.setStatus("ses_00000001", "running");
        const replay = yield* stop.resend();
        expect(replay.status).toBe(401);
        // Past the claim lease of the store, still inside the skew window.
        yield* TestClock.adjust(Duration.minutes(4));
        expect((yield* stop.resend()).status).toBe(401);
        // An uppercase spelling of the same signature is the same signature.
        const hex = stop.sent.headers[Signature.SIGNATURE_HEADER]?.slice("sha256=".length) ?? "";
        const upper = { [Signature.SIGNATURE_HEADER]: `sha256=${hex.toUpperCase()}` };
        expect((yield* stop.resend(upper)).status).toBe(401);
        expect(yield* Ref.get(gateway.stops)).toBe(1);
        expect((yield* raw("/v1/sessions/ses_00000001/stop", { method: "POST", body: "" })).status).toBe(202);
      }),
    ));

  test("a replayed create or message does nothing twice", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        const created = yield* post();
        expect((yield* created.resend()).headers.get("idempotent-replayed")).toBe("true");
        const message = yield* raw("/v1/sessions/ses_00000001/messages", { body: { text: "x", messageId: "m" } });
        expect(message.status).toBe(202);
        expect((yield* message.resend()).headers.get("idempotent-replayed")).toBe("true");
        expect(yield* Ref.get(gateway.creates)).toHaveLength(1);
        expect(yield* Ref.get(gateway.messages)).toHaveLength(1);
      }),
    ));
});

describe("idempotency", () => {
  test("same key and body replays, whatever the key order; another body conflicts", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        const first = yield* post({ ...create, metadata: { a: "1", b: "2" } });
        const same = yield* post({ metadata: { b: "2", a: "1" }, prompt: create.prompt, agent: create.agent });
        expect(same.json).toEqual(first.json);
        expect(same.headers.get("idempotent-replayed")).toBe("true");
        expect(first.headers.get("idempotent-replayed")).toBeNull();
        const other = yield* post({ ...create, prompt: "Something else" });
        expect(other.status).toBe(409);
        expect(other.json).toMatchObject({ error: "idempotency_key_reused" });
        expect(yield* Ref.get(gateway.creates)).toHaveLength(1);
      }),
    ));

  test("a key is forgotten after a day", () =>
    run(
      Effect.gen(function* () {
        yield* post();
        yield* TestClock.adjust(Duration.hours(24));
        expect((yield* post()).json).toMatchObject({ sessionId: "ses_00000002" });
      }),
    ));

  test("a concurrent duplicate is told to wait", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        const entered = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        yield* Ref.set(gateway.onCreate, Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(proceed)));
        const first = yield* Effect.forkScoped(post());
        yield* Deferred.await(entered);
        const second = yield* post();
        expect(second.status).toBe(409);
        expect(second.json).toMatchObject({ error: "request_in_progress", retryAfterSeconds: 2 });
        yield* Deferred.succeed(proceed, undefined);
        expect((yield* Fiber.join(first)).status).toBe(202);
        expect((yield* post()).headers.get("idempotent-replayed")).toBe("true");
      }),
    ));

  test("a failed create is retried under the same session id", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        yield* Ref.set(gateway.failNext, new Unavailable({ message: "down", retryAfterSeconds: 5 }));
        expect((yield* post()).status).toBe(503);
        expect((yield* post()).status).toBe(202);
        yield* Ref.set(gateway.onCreate, Effect.die("crash"));
        expect((yield* post(create, "task:2")).status).toBe(500);
        yield* Ref.set(gateway.onCreate, Effect.void);
        expect((yield* post(create, "task:2")).status).toBe(202);
        const ids = (yield* Ref.get(gateway.creates)).map((request) => request.event.externalSessionId);
        expect(ids).toEqual(["ses_00000001", "ses_00000001", "ses_00000002", "ses_00000002"]);
      }),
    ));

  test("messages are idempotent per session", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        yield* post(create, "a");
        yield* post(create, "b");
        const send = (session: string, text: string) =>
          raw(`/v1/sessions/${session}/messages`, { body: { text, messageId: "m1" } });
        expect((yield* send("ses_00000001", "x")).status).toBe(202);
        expect((yield* send("ses_00000002", "x")).headers.get("idempotent-replayed")).toBeNull();
        expect((yield* send("ses_00000001", "y")).json).toMatchObject({ error: "idempotency_key_reused" });
        expect(yield* Ref.get(gateway.messages)).toHaveLength(2);
      }),
    ));
});

describe("callback hosts", () => {
  const urls: ReadonlyArray<readonly [string, string]> = [
    ["http://board.example/x", "not_https"],
    ["ftp://board.example/x", "not_https"],
    ["not a url", "malformed"],
    ["https://evil.example/x", "not_listed"],
    ["https://board.example.evil.example/x", "not_listed"],
    ["https://sub.board.example/x", "not_listed"],
    ["https://board.example:8443/x", "not_listed"],
    ["https://board.example@evil.example/x", "credentials"],
    ["https://evil.example\\@board.example/", "not_listed"],
    ["https://127.0.0.1/x", "private_host"],
    ["https://0x7f.1/x", "private_host"],
    ["https://2130706433/x", "private_host"],
    ["https://017700000001/x", "private_host"],
    ["https://169.254.169.254/latest/meta-data", "private_host"],
    ["https://8.8.8.8/x", "private_host"],
    ["https://[::1]/x", "private_host"],
    ["https://[::ffff:10.0.0.1]/x", "private_host"],
    ["https://localhost/x", "private_host"],
    ["https://localhost./x", "private_host"],
    ["https://metadata.google.internal/x", "private_host"],
    ["https://nas.local/x", "private_host"],
    ["https://１２７.0.0.1/x", "private_host"],
  ];

  test("anything but a listed public https host is refused, even when listed", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        const results = yield* Effect.forEach(urls, ([url], i) =>
          post({ ...create, callback: { url } }, `k${i}`).pipe(
            Effect.map(({ status, json }) => ({ url, status, json })),
          ),
        );
        expect(results).toEqual(
          urls.map(([url, reason]) => ({
            url,
            status: 422,
            json: expect.objectContaining({ error: "callback_host_not_allowed", reason }),
          })),
        );
        expect(yield* Ref.get(gateway.creates)).toEqual([]);
        expect((yield* post({ ...create, callback: { url: "https://BOARD.example./x" } }, "ok")).status).toBe(202);
      }),
      { callbackHosts: ["board.example", "127.0.0.1", "8.8.8.8", "[::1]", "localhost", "nas.local"] },
    ));

  test("an empty list allows none", () =>
    run(
      Effect.gen(function* () {
        expect((yield* post({ ...create, callback: { url: "https://board.example/x" } })).status).toBe(422);
      }),
      { callbackHosts: [] },
    ));
});

describe("per-session MCP credentials", () => {
  test("are sealed in the vault, and appear nowhere else", () =>
    run(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const gateway = yield* TestGateway;
        const vault = yield* CredentialVault;
        const server = yield* TestServer;
        const { sessionId } = yield* client.create("k", { ...create, mcp: { [board]: bearer("tok-123") } });
        const sealed = yield* vault.sessionMcp(keyOf(sessionId), "board");
        expect(Redacted.value(sealed.bearer)).toBe("tok-123");
        yield* client.get(sessionId);
        expect(JSON.stringify(yield* Ref.get(gateway.creates))).not.toContain("tok-123");
        expect((yield* Ref.get(server.bodies)).join()).not.toContain("tok-123");
      }).pipe(Effect.provide(layerClient())),
    ));

  test("a retry may carry a newly minted bearer, but not another url", () =>
    run(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        yield* client.create("k", { ...create, mcp: { [board]: bearer("one") } });
        expect((yield* client.create("k", { ...create, mcp: { [board]: bearer("two") } })).replayed).toBe(true);
        const other = { ...bearer("two"), url: "https://board.example/elsewhere" };
        const conflict = yield* Effect.flip(client.create("k", { ...create, mcp: { [board]: other } }));
        expect(conflict._tag).toBe("idempotency_key_reused");
      }).pipe(Effect.provide(layerClient())),
    ));

  test("only for servers of the agent that take them, at allowed urls", () =>
    run(
      Effect.gen(function* () {
        const vault = yield* CredentialVault;
        const attempt = (mcp: Record<string, { bearer: string; url?: string }>, i: number) =>
          post({ ...create, mcp }, `k${i}`);
        const refused = [
          { other: { bearer: "t", url: "https://board.example/mcp" } },
          { ghost: { bearer: "t" } },
          { shared: { bearer: "t" } },
          { fixed: { bearer: "t", url: "https://board.example/mcp" } },
          { board: { bearer: "t" } },
          { board: { bearer: "t", url: "https://evil.example/mcp" } },
          { board: { bearer: "t", url: "https://127.0.0.1/mcp" } },
        ];
        const results = yield* Effect.forEach(refused, attempt);
        expect(results.map(({ status }) => status)).toEqual(refused.map(() => 422));
        expect(results[0]?.json).toMatchObject({ error: "mcp_server_not_allowed", server: "other" });
        expect((yield* Effect.flip(vault.sessionMcp(keyOf("ses_00000007"), "board")))._tag).toBe("MissingCredential");
        expect((yield* attempt({ fixed: { bearer: "t" } }, 99)).status).toBe(202);
      }),
    ));

  test("are removed when the session is refused, kept when it may have started", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        const vault = yield* CredentialVault;
        const body = { ...create, mcp: { board: { bearer: "t", url: "https://board.example/mcp" } } };
        yield* Ref.set(gateway.failNext, new RepositoryNotAllowed({ repository: "a/b", message: "no" }));
        yield* post(body, "a");
        expect((yield* Effect.flip(vault.sessionMcp(keyOf("ses_00000001"), "board")))._tag).toBe("MissingCredential");
        yield* Ref.set(gateway.failNext, new Unavailable({ message: "down", retryAfterSeconds: 1 }));
        yield* post(body, "b");
        expect(Redacted.value((yield* vault.sessionMcp(keyOf("ses_00000002"), "board")).bearer)).toBe("t");
      }),
    ));
});

describe("a captured create", () => {
  test("starts nothing under another, or without any, idempotency key", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        const first = yield* post(create, "task:1");
        expect(first.status).toBe(202);
        const stolen = yield* first.resend({ "idempotency-key": "task:2" });
        expect(stolen.status).toBe(401);
        expect(yield* Effect.promise(() => stolen.json())).toMatchObject({ error: "unauthenticated", reason: "mismatch" });
        expect(yield* Ref.get(gateway.creates)).toHaveLength(1);
        const again = yield* first.resend();
        expect(again.status).toBe(202);
        expect(again.headers.get("idempotent-replayed")).toBe("true");
        expect(yield* Ref.get(gateway.creates)).toHaveLength(1);
      }),
    ));

  test("cannot move text between the key and the body", () =>
    run(
      Effect.gen(function* () {
        const gateway = yield* TestGateway;
        const inner = JSON.stringify(create);
        const first = yield* post(`x.${inner}`, "k");
        expect(first.status).toBe(400);
        const server = yield* TestServer;
        const moved = yield* server.fetch(
          new Request(`https://sortie.example${first.sent.path}`, {
            method: "POST",
            headers: { ...first.sent.headers, "idempotency-key": "k.x" },
            body: inner,
          }),
        );
        expect(moved.status).toBe(401);
        expect(yield* Ref.get(gateway.creates)).toHaveLength(0);
      }),
    ));
});
