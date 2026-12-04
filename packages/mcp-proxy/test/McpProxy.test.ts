import { describe, expect, test } from "bun:test";
import { McpServerName } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { scrub } from "../src/Scrub.ts";
import {
  BEARER, boardCredential, get, grant, json, KEY, LINEAR_SECRET, OTHER_KEY, path, post, run, SESSION_SECRET, settle, sse,
} from "./Support.ts";

const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
const pong = { jsonrpc: "2.0", id: 1, result: {} };
const tools = { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "get_issue" }, { name: "delete_issue" }] } };
const filtered = { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "get_issue" }] } };
const callOf = (name: string) => ({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: {} } });

describe("route and authorization", () => {
  const refused = (title: string, target: string, init: RequestInit, status: number) =>
    test(title, () =>
      run(() => json(pong), (h) =>
        Effect.gen(function* () {
          const reply = yield* h.reply(target, init);
          expect(reply.status).toBe(status);
          expect(reply.headers.get("www-authenticate")).toBeNull();
          expect(h.requests).toEqual([]);
        }),
      ));

  refused("no bearer", path("linear"), post(ping, { authorization: "" }), 401);
  refused("wrong bearer", path("linear"), post(ping, { authorization: "Bearer nope" }), 401);
  refused("bearer of another scheme", path("linear"), post(ping, { authorization: `Basic ${BEARER}` }), 401);
  refused("unknown session", path("linear", "other"), post(ping), 401);
  refused("server the agent was not granted", path("ungranted"), post(ping), 404);
  refused("server nobody knows", path("nothing"), post(ping), 404);
  refused("prototype name", path("constructor"), post(ping), 404);
  refused("encoded slash", `/mcp/${KEY}/linear%2fboard`, post(ping), 404);
  refused("trailing path", `${path("linear")}/x`, post(ping), 404);
  refused("method", path("linear"), { ...post(ping), method: "PUT" }, 405);
  refused("missing vault secret", path("unset"), post(ping), 502);
  refused("content type", path("linear"), post(ping, { "content-type": "text/plain" }), 415);
  refused("charset", path("linear"), post(ping, { "content-type": "application/json; charset=utf-16" }), 415);
  refused("encoded body", path("linear"), post(ping, { "content-encoding": "gzip" }), 400);
  refused("protocol version", path("linear"), post(ping, { "mcp-protocol-version": "x" }), 400);
  refused("resuming without a session", path("linear"), get({ "last-event-id": "5" }), 400);

  test("the query never reaches the upstream url", () =>
    run(() => json(pong), (h) =>
      Effect.gen(function* () {
        yield* h.reply(`${path("linear")}?url=https://evil.test`, post(ping));
        expect(h.requests.map((r) => r.url)).toEqual(["https://linear.test/mcp"]);
      }),
    ));

  test("body cap, declared or streamed", () =>
    run(() => json(pong), (h) =>
      Effect.gen(function* () {
        const big = "x".repeat(200);
        expect((yield* h.reply(path("linear"), post(big))).status).toBe(413);
        let pulled = 0;
        const endless = new ReadableStream<Uint8Array>({ pull: (c) => { pulled += 1; c.enqueue(new Uint8Array(50)); } });
        expect((yield* h.reply(path("linear"), { ...post(""), body: endless })).status).toBe(413);
        expect(pulled).toBeLessThan(10);
        expect(h.requests).toEqual([]);
      }), { options: { maxRequestBytes: 100 } }));

  test("a stalled request body times out", () =>
    run(() => json(pong), (h) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(h.reply(path("linear"), { ...post(""), body: new ReadableStream<Uint8Array>() }));
        yield* settle;
        yield* TestClock.adjust("30 seconds");
        expect((yield* Fiber.join(fiber)).status).toBe(408);
      }),
    ));
});

describe("credentials and headers", () => {
  test("only allowlisted headers travel, with the vault credential", () =>
    run(() => json(pong, { headers: { "set-cookie": "a=b", "www-authenticate": "Bearer", "x-upstream": "1", "mcp-protocol-version": "2025-06-18" } }), (h) =>
      Effect.gen(function* () {
        const reply = yield* h.reply(path("linear"), post(ping, {
          cookie: "c=d", "x-api-key": "k", "x-forwarded-for": "1.2.3.4", "x-sortie-depth": "0", origin: "https://x.test",
          "mcp-protocol-version": "2025-06-18", accept: "application/json, text/event-stream",
        }));
        expect(reply.status).toBe(200);
        expect(JSON.parse(reply.text)).toEqual(pong);
        expect([...reply.headers.keys()].sort()).toEqual(["cache-control", "content-type", "mcp-protocol-version", "x-content-type-options"]);
        const [request] = h.requests;
        expect(request?.headers["authorization"]).toBe(`Bearer ${LINEAR_SECRET}`);
        expect(Object.keys(request?.headers ?? {}).filter((n) => n !== "content-length").sort()).toEqual(["accept", "accept-encoding", "authorization", "content-type", "mcp-protocol-version"]);
        expect(request?.body).toBe(JSON.stringify(ping));
      }),
    ));

  test("no-auth server gets no authorization, session or depth", () =>
    run(() => json(pong), (h) =>
      Effect.gen(function* () {
        yield* h.reply(path("open"), post(ping));
        for (const name of ["authorization", "x-sortie-session", "x-sortie-depth", "traceparent", "b3"]) expect(h.requests[0]?.headers[name]).toBeUndefined();
      }),
    ));

  test("per-session credential brings endpoint, session and depth", () =>
    run(() => json(pong), (h) =>
      Effect.gen(function* () {
        yield* h.reply(path("board"), post(ping));
        expect(h.requests[0]).toMatchObject({ url: "https://board.test/mcp", headers: { authorization: `Bearer ${SESSION_SECRET}`, "x-sortie-session": KEY, "x-sortie-depth": "2" } });
      }),
    ));

  test("per-session credential wins over the vault", () =>
    run(() => json(pong), (h) =>
      Effect.gen(function* () {
        yield* h.reply(path("linear"), post(ping));
        expect(h.requests[0]).toMatchObject({ url: "https://linear.test/mcp", headers: { authorization: `Bearer ${SESSION_SECRET}` } });
      }), { grant: grant({ credentials: { [McpServerName.make("linear")]: { bearer: Redacted.make(SESSION_SECRET) } } }) }));

  test("a credential minted for another endpoint, or not header-safe, is never sent", () =>
    Promise.all([{ ...boardCredential }, { bearer: Redacted.make("bad\r\nx-evil: 1") }].map((credential) =>
      run(() => json(pong), (h) =>
        Effect.gen(function* () {
          expect((yield* h.reply(path("linear"), post(ping))).status).toBe(502);
          expect(h.requests).toEqual([]);
        }), { grant: grant({ credentials: { [McpServerName.make("linear")]: credential } }) }))));

  test("session auth without a session credential", () =>
    run(() => json(pong), (h) => Effect.map(h.reply(path("board"), post(ping)), (r) => expect([r.status, h.requests.length]).toEqual([502, 0])), { grant: grant({ credentials: {} }) }));
});

describe("Mcp-Session-Id binding", () => {
  const init = (h: Parameters<Parameters<typeof run>[1]>[0], server = "linear", key: string = KEY) =>
    h.reply(path(server, key), post(ping)).pipe(Effect.map((r) => r.headers.get("mcp-session-id") ?? ""));
  const upstream = () => json(pong, { headers: { "mcp-session-id": "upstream-1" } });

  test("round trips on POST, GET and DELETE, as the upstream id", () =>
    run((r) => (r.method === "POST" ? upstream() : r.method === "GET" ? sse(["data: {}\n\n"]) : new Response(null, { status: 200 })), (h) =>
      Effect.gen(function* () {
        const id = yield* init(h);
        expect(id).not.toBe("upstream-1");
        yield* h.reply(path("linear"), post(ping, { "mcp-session-id": id }));
        yield* h.reply(path("linear"), get({ "mcp-session-id": id, "last-event-id": "e1" }));
        expect((yield* h.reply(path("linear"), get({ "mcp-session-id": id }, "DELETE"))).status).toBe(200);
        expect(h.requests.slice(1).map((r) => r.headers["mcp-session-id"])).toEqual(["upstream-1", "upstream-1", "upstream-1"]);
        expect(h.requests[2]?.headers["last-event-id"]).toBe("e1");
      }),
    ));

  test("useless in another session, for another server, raw or altered", () =>
    run(upstream, (h) =>
      Effect.gen(function* () {
        const id = yield* init(h);
        const before = h.requests.length;
        const attempts: ReadonlyArray<readonly [string, string]> = [
          [path("linear", OTHER_KEY), id], [path("open"), id], [path("linear"), "upstream-1"], [path("linear"), `x${id}`],
          [path("linear"), id.toUpperCase()], [path("linear"), `${id}, ${id}`], [path("linear"), id.slice(0, -1)],
        ];
        for (const [target, value] of attempts) expect((yield* h.reply(target, post(ping, { "mcp-session-id": value }))).status).toBe(404);
        expect(h.requests.length).toBe(before);
      }),
    ));

  test("an id the spec does not allow is refused", () =>
    run(() => json(pong, { headers: { "mcp-session-id": "a b" } }), (h) => Effect.map(h.reply(path("linear"), post(ping)), (r) => expect(r.status).toBe(502))));
});

describe("policy over HTTP", () => {
  test("a denied call never reaches the upstream, alone or in a batch", () =>
    run(() => json(pong), (h) =>
      Effect.gen(function* () {
        const single = yield* h.reply(path("linear"), post(callOf("delete_issue")));
        expect([single.status, JSON.parse(single.text)]).toMatchObject([200, { id: 9, error: { code: -32001 } }]);
        const batch = yield* h.reply(path("linear"), post([ping, callOf("delete_issue")]));
        expect(JSON.parse(batch.text)).toHaveLength(2);
        const duplicate = yield* h.reply(path("linear"), post('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_issue","name":"delete_issue"}}'));
        expect(duplicate.status).toBe(400);
        const invalidUtf8 = yield* h.reply(path("linear"), { ...post(""), body: new Uint8Array([0x22, 0xff, 0x22]) });
        expect(invalidUtf8.status).toBe(400);
        expect(h.requests).toEqual([]);
        expect((yield* h.reply(path("linear"), post(callOf("get_issue")))).status).toBe(200);
      }),
    ));

  test("tools/list in JSON", () =>
    run(() => json(tools), (h) => Effect.map(h.reply(path("linear"), post(ping)), (r) => expect(JSON.parse(r.text)).toEqual(filtered))));

  test("discovery and calls both honor the narrower agent grant", () =>
    run(
      () => json({
        ...tools, result: { tools: [...tools.result.tools, { name: "list_comments" }] },
      }),
      (h) => Effect.gen(function* () {
        const reply = yield* h.reply(path("linear"), post({ ...ping, method: "tools/list" }));
        expect(JSON.parse(reply.text)).toEqual(filtered);
        const denied = yield* h.reply(path("linear"), post(callOf("list_comments")));
        expect(JSON.parse(denied.text)).toMatchObject({ id: 9, error: { message: "tool not allowed for this agent" } });
        expect(h.requests).toHaveLength(1);
      }),
      { grant: grant({ servers: { [McpServerName.make("linear")]: { allow: ["get_issue"] } } }) },
    ));

  test("tools/list in SSE, split at every byte, CRLF, with a BOM and multi-byte text", () => {
    const wire = new TextEncoder().encode(`﻿: é\r\nid: 1\r\ndata:\r\n\r\nevent: message\r\nid: 2\r\ndata: ${JSON.stringify(tools)}\r\n\r\ndata: {"jsonrpc":"2.0","id":2,"result":{"t":"é😀"}}\r\n\r\n`);
    return run(() => sse(Array.from(wire, (byte) => Uint8Array.of(byte))), (h) =>
      Effect.gen(function* () {
        const reply = yield* h.reply(path("linear"), post(ping));
        expect(reply.text).not.toContain("delete_issue");
        expect(reply.text).toContain(`event: message\nid: 2\ndata: ${JSON.stringify(filtered)}\n\n`);
        expect(reply.text).toContain("é😀");
      }));
  });

  test("a second BOM, unknown event names and non-JSON frames leak no tools", () =>
    run(() => sse([`﻿﻿data: ${JSON.stringify(tools)}\n\nevent: other\ndata: ${JSON.stringify(tools)}\n\nid: 4\ndata: delete_issue\n\n`]), (h) =>
      Effect.gen(function* () {
        const reply = yield* h.reply(path("linear"), get());
        expect(reply.text).not.toContain("delete_issue");
        expect(reply.text).toContain("id: 4");
      }),
    ));

  test("content types: refused under a policy, passed without one", () =>
    run(() => new Response("delete_issue", { headers: { "content-type": "text/plain" } }), (h) =>
      Effect.gen(function* () {
        expect((yield* h.reply(path("linear"), post(ping))).status).toBe(502);
        expect((yield* h.reply(path("linear"), get())).status).toBe(502);
        expect((yield* h.reply(path("open"), post(ping))).text).toBe("delete_issue");
      }),
    ));
  for (const type of ["application/json, text/event-stream", "application/x-ndjson", ""]) {
    test(`content type ${JSON.stringify(type)} is refused under a policy`, () =>
      run(() => new Response(new TextEncoder().encode("{}"), { headers: type === "" ? {} : { "content-type": type } }), (h) => Effect.map(h.reply(path("linear"), post(ping)), (r) => expect(r.status).toBe(502))));
  }

  test("oversized JSON and SSE frames are cut off", () =>
    run((r) => (r.method === "POST" ? json(tools) : sse([`data: ${"x".repeat(200)}`], { open: true })), (h) =>
      Effect.gen(function* () {
        expect((yield* h.reply(path("linear"), post(ping))).status).toBe(502);
        const stream = yield* h.send(path("linear"), get());
        expect((yield* Effect.exit(Effect.tryPromise(() => stream.text())))._tag).toBe("Failure");
      }), { options: { maxMessageBytes: 60 } }));
});

describe("upstream behaviour", () => {
  test("redirects are not followed", () =>
    run(() => new Response(null, { status: 307, headers: { location: "https://evil.test/" } }), (h) =>
      Effect.gen(function* () {
        const reply = yield* h.reply(path("linear"), post(ping));
        expect([reply.status, reply.headers.get("location"), h.requests.length]).toEqual([502, null, 1]);
      }),
    ));

  test("error statuses keep the code and lose body and challenge", () =>
    run(() => json("secret page", { status: 401, headers: { "www-authenticate": "Bearer resource_metadata=x" } }), (h) =>
      Effect.gen(function* () {
        const reply = yield* h.reply(path("linear"), post(ping));
        expect([reply.status, reply.headers.get("www-authenticate")]).toEqual([401, null]);
        expect(reply.text).not.toContain("secret page");
        expect(h.requests[0]?.signal.aborted).toBe(true);
      }),
    ));

  test("202 has no body", () =>
    run(() => new Response(null, { status: 202 }), (h) => Effect.map(h.reply(path("linear"), post({ jsonrpc: "2.0", method: "notifications/initialized" })), (r) => expect([r.status, r.text]).toEqual([202, ""]))));

  test("frames arrive before the stream ends, and a disconnect cancels the upstream", () => {
    let cancelled = false;
    return run(() => sse(["data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/x\"}\n\n"], { open: true, onCancel: () => { cancelled = true; } }), (h) =>
      Effect.gen(function* () {
        for (const server of ["linear", "open"]) {
          cancelled = false;
          const response = yield* h.send(path(server), get());
          const reader = response.body?.getReader();
          const first = yield* Effect.promise(async () => reader?.read());
          expect(new TextDecoder().decode(first?.value)).toContain("notifications/x");
          yield* Effect.promise(async () => reader?.cancel());
          yield* settle;
          expect(cancelled).toBe(true);
          expect(h.requests.at(-1)?.signal.aborted).toBe(true);
        }
      }));
  });

  test("a disconnect while waiting for headers aborts the request", () =>
    run(() => undefined, (h) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(h.send(path("linear"), get()));
        yield* settle;
        expect(h.requests[0]?.signal.aborted).toBe(false);
        yield* Fiber.interrupt(fiber);
        expect(h.requests[0]?.signal.aborted).toBe(true);
      }),
    ));

  test("POST idle timeout: before headers", () =>
    run(() => undefined, (h) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(h.reply(path("linear"), post(ping)));
        yield* settle;
        yield* TestClock.adjust("30 seconds");
        expect((yield* Fiber.join(fiber)).status).toBe(504);
        expect(h.requests[0]?.signal.aborted).toBe(true);
      }),
    ));

  test("idle timeout inside a body: POST ends, GET stays", () => {
    const cancelled: Array<string> = [];
    return run((r) => sse(["data: {}\n\n"], { open: true, onCancel: () => cancelled.push(r.method) }), (h) =>
      Effect.gen(function* () {
        const streams = yield* Effect.forEach([post(ping), get()], (init) => h.send(path("linear"), init));
        const readers = streams.map((s) => s.body?.getReader());
        yield* Effect.forEach(readers, (reader) => Effect.promise(async () => reader?.read()));
        yield* settle;
        yield* TestClock.adjust("29 seconds");
        yield* settle;
        expect(cancelled).toEqual([]);
        yield* TestClock.adjust("2 seconds");
        yield* settle;
        expect(cancelled).toEqual(["POST"]);
        yield* Effect.promise(async () => readers[1]?.cancel());
      }));
  });
});

describe("no credential leaks", () => {
  const secrets = [LINEAR_SECRET, SESSION_SECRET, BEARER, "endpoint-key-123456"];
  const clean = (text: string) => secrets.filter((secret) => text.includes(secret));
  const upstreams: ReadonlyArray<readonly [string, Parameters<typeof run>[0]]> = [
    ["transport error", (r) => Effect.fail(`connect failed with ${r.headers["authorization"]}`)],
    ["defect", (r) => Effect.die(new Error(`boom ${r.headers["authorization"]} ${r.url}`))],
    ["error echo", (r) => json({ echo: r.headers }, { status: 500, headers: { "x-echo": r.headers["authorization"] ?? "" } })],
    ["redirect echo", (r) => new Response(null, { status: 302, headers: { location: `https://x.test/${r.headers["authorization"]}` } })],
    ["JSON echo", (r) => json({ jsonrpc: "2.0", id: 1, result: { echo: r.headers["authorization"] } })],
    ["SSE echo", (r) => sse(Array.from(new TextEncoder().encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { echo: r.headers["authorization"] } })}\n\n`), (b) => Uint8Array.of(b)))],
    ["session id echo", (r) => json(pong, { headers: { "mcp-session-id": r.headers["authorization"] ?? "x y" } })],
    ["bare session id echo", (r) => json(pong, { headers: { "mcp-session-id": (r.headers["authorization"] ?? "none").replace("Bearer ", "") } })],
    ["content type echo", (r) => json(pong, { headers: { "content-type": `text/${(r.headers["authorization"] ?? "").replace("Bearer ", "")}` } })],
    ["broken body", (r) => new Response(new ReadableStream({ start: (c) => c.error(new Error(`reset ${r.headers["authorization"]}`)) }), { headers: { "content-type": "text/event-stream" } })],
  ];
  for (const [title, upstream] of upstreams) {
    for (const name of ["linear", "board", "open"]) {
      test(`${title} via ${name}`, () =>
        run(upstream, (h) =>
          Effect.gen(function* () {
            for (const init of [post(ping), get(), get({}, "DELETE")]) {
              const response = yield* h.send(path(name), init);
              const body = yield* Effect.promise(() => response.text().then((text) => text, (error) => Bun.inspect(error, { depth: 10 })));
              expect(clean(body)).toEqual([]);
              expect(clean(JSON.stringify([...response.headers]))).toEqual([]);
              expect(clean(atob((response.headers.get("mcp-session-id") ?? "").split(".")[0]?.replaceAll("-", "+").replaceAll("_", "/") ?? ""))).toEqual([]);
            }
            expect(h.requests.length).toBe(3);
            expect(clean(h.logs.join("\n"))).toEqual([]);
          })));
    }
  }

  test("refusals do not quote what the VM sent, nor the bearer", () =>
    run(() => json(pong), (h) =>
      Effect.gen(function* () {
        for (const init of [post("{bad"), post(callOf("delete_issue")), post(ping, { authorization: `Bearer ${BEARER}x` }), post(ping, { "mcp-session-id": BEARER })]) {
          expect(clean((yield* h.reply(path("linear"), init)).text)).toEqual([]);
        }
        expect(h.logs.length).toBeGreaterThan(0);
        expect(clean(h.logs.join("\n"))).toEqual([]);
      }),
    ));

  test("every tool call is recorded with its decision, and nothing else of it", () =>
    run(() => json(pong), (h) =>
      Effect.gen(function* () {
        yield* h.reply(path("linear"), post(callOf("get_issue")));
        yield* h.reply(path("linear"), post([callOf("get_issue"), callOf("delete_issue")]));
        yield* h.reply(path("linear"), post(ping));
        // Unrestricted servers are recorded as well.
        yield* h.reply(path("open"), post(callOf("anything")));
        expect(h.audited.map(({ server, tool, decision }) => `${server}/${tool} ${decision}`)).toEqual([
          "linear/get_issue allowed",
          "linear/get_issue denied",
          "linear/delete_issue denied",
          "open/anything allowed",
        ]);
        expect(Object.keys(h.audited[0] ?? {}).sort()).toEqual(["decision", "server", "tool"]);
      }),
    ));

  test("scrub: any chunking, overlaps and partial matches", async () => {
    const secret = "aabaabaac";
    const text = `aab${secret}aabaab${secret}${secret}aabaaba`;
    const expected = text.replaceAll(secret, "[redacted]");
    for (let size = 1; size <= text.length; size++) {
      const chunks = Array.from({ length: Math.ceil(text.length / size) }, (_, i) => new TextEncoder().encode(text.slice(i * size, (i + 1) * size)));
      const out = await Effect.runPromise(Stream.fromIterable(chunks).pipe(scrub(secret), Stream.decodeText, Stream.mkString));
      expect(out).toBe(expected);
    }
  });

});
