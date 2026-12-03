import { describe, expect, test } from "bun:test";
import { Crypto } from "@sortie/core";
import type { InboundEvent, Integration, SessionStarted } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpIntegration, layerHttp, signHttpRequest, verifyHttpRequest } from "../src/index.ts";
import type { HttpInboundBody } from "../src/index.ts";
import { fakeHttp, json } from "./FakeHttp.ts";
import type { Handler } from "./FakeHttp.ts";

const SECRET = "http-secret";

const run = <A, E>(f: (http: Integration) => Effect.Effect<A, E>, handler: Handler = () => json({ ok: true })) => {
  const fake = fakeHttp(handler);
  const program = Effect.gen(function* () {
    const http = yield* HttpIntegration;
    return yield* f(http);
  }).pipe(Effect.provide(layerHttp({ keys: [{ id: "default", secret: Redacted.make(SECRET) }], callbackHosts: [] }).pipe(Layer.provide(fake.layer))));
  return { requests: fake.requests, result: Effect.runPromise(Effect.result(program)) };
};

const runOk = async <A, E>(f: (http: Integration) => Effect.Effect<A, E>, handler?: Handler) => {
  const { requests, result } = run(f, handler);
  const r = await result;
  if (r._tag === "Failure") throw new Error(`unexpected failure: ${JSON.stringify(r.failure)}`);
  return { value: r.success, requests };
};

const runErr = async <A, E>(f: (http: Integration) => Effect.Effect<A, E>, handler?: Handler) => {
  const r = await run(f, handler).result;
  if (r._tag === "Success") throw new Error("expected failure");
  return r.failure;
};

const signed = async (payload: unknown, options: { timestamp?: number; secret?: string; signature?: string } = {}) => {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const timestamp = options.timestamp ?? Date.now();
  const signature =
    options.signature ?? (await Effect.runPromise(signHttpRequest(options.secret ?? SECRET, body, timestamp)));
  return {
    method: "POST",
    url: new URL("http://worker.test/hooks/http"),
    headers: new Headers({ "x-sortie-timestamp": String(timestamp), "x-sortie-signature": signature }),
    body,
  };
};

const start: HttpInboundBody = {
  type: "start",
  tenantId: "client-1",
  sessionId: "s-1",
  requester: { id: "u-1", name: "Ada" },
  task: { title: "Do it", body: "Please do it", identifier: "T-1" },
  hints: { repository: "acme/api" },
  callbackUrl: "http://client.test/callback",
};

const decodeOk = async (payload: unknown): Promise<ReadonlyArray<InboundEvent>> => {
  const request = await signed(payload);
  return (await runOk((h) => h.decode(request))).value;
};

describe("signature", () => {
  test("signHttpRequest matches the documented scheme", async () => {
    const sig = await Effect.runPromise(signHttpRequest(SECRET, "{}", 123));
    const hex = await Effect.runPromise(Crypto.hmacSha256Hex(SECRET, "123.{}"));
    expect(sig).toBe(`sha256=${hex}`);
  });

  test("accepts a valid signature", async () => {
    expect(await decodeOk(start)).toHaveLength(1);
  });

  test("rejects a bad signature", async () => {
    const request = await signed(start, { secret: "wrong" });
    expect(await runErr((h) => h.decode(request))).toMatchObject({ _tag: "InvalidWebhook", reason: "bad signature" });
  });

  test("rejects a signature without the sha256= prefix", async () => {
    const hex = await Effect.runPromise(Crypto.hmacSha256Hex(SECRET, `1.x`));
    const request = await signed(start, { signature: hex });
    expect(await runErr((h) => h.decode(request))).toMatchObject({ _tag: "InvalidWebhook" });
  });

  test("rejects a tampered body", async () => {
    const request = await signed(start);
    const tampered = { ...request, body: request.body.replace("Do it", "Do evil") };
    expect(await runErr((h) => h.decode(tampered))).toMatchObject({ _tag: "InvalidWebhook" });
  });

  test("enforces the 5 minute skew window", async () => {
    const stale = await signed(start, { timestamp: Date.now() - 5 * 60_000 - 1000 });
    expect(await runErr((h) => h.decode(stale))).toMatchObject({ _tag: "InvalidWebhook" });
    const future = await signed(start, { timestamp: Date.now() + 5 * 60_000 + 1000 });
    expect(await runErr((h) => h.decode(future))).toMatchObject({ _tag: "InvalidWebhook" });
    const recent = await signed(start, { timestamp: Date.now() - 4 * 60_000 });
    expect((await runOk((h) => h.decode(recent))).value).toHaveLength(1);
  });

  test("rejects missing headers", async () => {
    const request = await signed(start);
    request.headers.delete("x-sortie-timestamp");
    expect(await runErr((h) => h.decode(request))).toMatchObject({ _tag: "InvalidWebhook" });
  });

  test("verifyHttpRequest is usable by clients receiving callbacks", async () => {
    const request = await signed(start);
    await Effect.runPromise(verifyHttpRequest(SECRET, request.headers, request.body));
  });
});

describe("decoding", () => {
  test("start → SessionStarted", async () => {
    expect(await decodeOk(start)).toEqual([
      {
        _tag: "SessionStarted",
        source: "http",
        tenantId: "client-1",
        externalSessionId: "s-1",
        requester: { id: "u-1", name: "Ada" },
        task: { title: "Do it", body: "Please do it", identifier: "T-1" },
        hints: { repository: "acme/api" },
        meta: { callbackUrl: "http://client.test/callback" },
      },
    ]);
  });

  test("start without hints or callback", async () => {
    const { hints: _h, callbackUrl: _c, ...bare } = start as Extract<HttpInboundBody, { type: "start" }>;
    const [event] = await decodeOk(bare);
    expect(event).toMatchObject({ _tag: "SessionStarted", hints: {}, meta: {} });
  });

  test("prompt → UserPrompted", async () => {
    expect(
      await decodeOk({ type: "prompt", tenantId: "client-1", sessionId: "s-1", author: { id: "u-2" }, body: "more" }),
    ).toEqual([
      {
        _tag: "UserPrompted",
        source: "http",
        tenantId: "client-1",
        externalSessionId: "s-1",
        author: { id: "u-2" },
        body: "more",
      },
    ]);
  });

  test("stop → StopRequested", async () => {
    expect(await decodeOk({ type: "stop", tenantId: "client-1", sessionId: "s-1" })).toEqual([
      { _tag: "StopRequested", source: "http", tenantId: "client-1", externalSessionId: "s-1" },
    ]);
  });

  test("invalid JSON and unknown types are rejected", async () => {
    const bad = await signed("{nope");
    expect(await runErr((h) => h.decode(bad))).toMatchObject({ _tag: "InvalidWebhook" });
    const unknown = await signed({ type: "explode", tenantId: "t", sessionId: "s" });
    expect(await runErr((h) => h.decode(unknown))).toMatchObject({ _tag: "InvalidWebhook" });
  });
});

describe("reporter", () => {
  const ctx = {
    source: "http",
    tenantId: "client-1",
    externalSessionId: "s-1",
    meta: { callbackUrl: "http://client.test/callback" },
  };

  test("acknowledge posts a signed thought to the callback", async () => {
    const [event] = await decodeOk(start);
    const { requests } = await runOk((h) => h.acknowledge(event as SessionStarted));
    expect(requests).toHaveLength(1);
    const req = requests[0];
    if (!req) throw new Error("no request");
    expect(req.url).toBe("http://client.test/callback");
    expect(JSON.parse(req.body)).toEqual({
      sessionId: "s-1",
      activity: { type: "thought", body: "Starting a sandbox for this task…" },
    });
    await Effect.runPromise(verifyHttpRequest(SECRET, new Headers(req.headers), req.body));
  });

  test("acknowledge without callback is a no-op", async () => {
    const { requests } = await runOk((h) =>
      h.acknowledge({
        _tag: "SessionStarted",
        source: "http",
        tenantId: "t",
        externalSessionId: "s",
        requester: { id: "u" },
        task: { title: "t", body: "b" },
        hints: {},
        meta: {},
      }),
    );
    expect(requests).toHaveLength(0);
  });

  test("activity payloads", async () => {
    const { requests } = await runOk((h) => {
      const r = h.reporter(ctx);
      return Effect.all([
        r.thought("hmm", { ephemeral: true }),
        r.action("Edit", "a.ts"),
        r.response("done"),
        r.error("boom"),
        r.requestAuth({ url: "https://w/settings", providerName: "Anthropic", body: "Add a key", userId: "u-1" }),
        r.addLink({ label: "PR", url: "https://github.com/acme/api/pull/1" }),
      ]);
    });
    expect(requests.map((r) => JSON.parse(r.body).activity)).toEqual([
      { type: "thought", body: "hmm", ephemeral: true },
      { type: "action", action: "Edit", parameter: "a.ts" },
      { type: "response", body: "done" },
      { type: "error", body: "boom" },
      { type: "auth", url: "https://w/settings", providerName: "Anthropic", body: "Add a key", userId: "u-1" },
      { type: "link", label: "PR", url: "https://github.com/acme/api/pull/1" },
    ]);
  });

  test("callback HTTP errors become IntegrationError", async () => {
    const err = await runErr(
      (h) => h.reporter(ctx).response("x"),
      () => new Response("no", { status: 503 }),
    );
    expect(err).toMatchObject({ _tag: "IntegrationError", integration: "http" });
  });

  test("no install flow", async () => {
    const { value } = await runOk((h) => Effect.succeed(h.install));
    expect(value).toBeUndefined();
  });
});
