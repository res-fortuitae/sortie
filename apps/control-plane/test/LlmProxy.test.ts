import { describe, expect, test } from "bun:test";
import { SessionKey } from "@sortie/core";
import { makeMemoryStore } from "@sortie/testing";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AnthropicApi } from "../src/Config.ts";
import { budgetExceeded, handleLlm, parseLlmRoute, sessionTokenFrom, upstreamLlmHeaders } from "../src/LlmProxy.ts";
import { costOf, LlmUsage, makeLlmUsage, metered, type Usage } from "../src/LlmUsage.ts";
import { type ProxyGrant, type Sessions, Tenants } from "../src/Rpc.ts";
import { answer, grant, layerSessionsGranting, layerTenantsMemory, layerUpstream, webRequest } from "./Harness.ts";

describe("parseLlmRoute", () => {
  test("maps /llm/<key>/v1/messages to the upstream path", () => {
    expect(parseLlmRoute("/llm/linear_abc/v1/messages")).toEqual({ sessionKey: SessionKey.make("linear_abc"), path: "/v1/messages" });
    expect(parseLlmRoute("/llm/k/v1/messages/count_tokens")?.path).toBe("/v1/messages/count_tokens");
  });
  test("rejects everything else a key can do, and traversal", () => {
    for (const path of ["files", "messages/batches", "messages/", "models", "messages/../files", ""]) {
      expect(parseLlmRoute(`/llm/k/v1/${path}`)).toBeUndefined();
    }
    expect(parseLlmRoute("/llm/k/v2/messages")).toBeUndefined();
    expect(parseLlmRoute("/llm/k/v1/../admin")).toBeUndefined();
    expect(parseLlmRoute("/llm/k")).toBeUndefined();
  });
});

describe("sessionTokenFrom", () => {
  test("reads x-api-key first, then a Bearer token", () => {
    expect(sessionTokenFrom(new Headers({ "x-api-key": "tok-a", authorization: "Bearer tok-b" }))).toBe("tok-a");
    expect(sessionTokenFrom(new Headers({ authorization: "Bearer tok-b" }))).toBe("tok-b");
    expect(sessionTokenFrom(new Headers({ authorization: "Basic abc" }))).toBeUndefined();
    expect(sessionTokenFrom(new Headers())).toBeUndefined();
  });
});

describe("upstreamLlmHeaders", () => {
  test("strips the session token and injects the real key", () => {
    const out = upstreamLlmHeaders(
      new Headers({
        "x-api-key": "session-token",
        authorization: "Bearer session-token",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "tools-2024",
        "content-type": "application/json",
        host: "worker.local",
        "content-length": "123",
        "cf-connecting-ip": "1.2.3.4",
      }),
      "sk-ant-real",
    );
    expect(out.get("x-api-key")).toBe("sk-ant-real");
    expect(out.has("authorization")).toBe(false);
    expect(out.get("anthropic-beta")).toBe("tools-2024");
    expect(out.get("content-type")).toBe("application/json");
    for (const dropped of ["host", "content-length", "cf-connecting-ip"]) expect(out.has(dropped)).toBe(false);
    const values: string[] = [];
    out.forEach((value) => values.push(value));
    expect(values.some((v) => v.includes("session-token"))).toBe(false);
  });

  test("defaults anthropic-version", () => {
    expect(upstreamLlmHeaders(new Headers(), "k").get("anthropic-version")).toBe("2023-06-01");
  });
});

describe("budgetExceeded", () => {
  test("at the budget, by either account", () => {
    expect(budgetExceeded({ costUsd: 1, maxBudgetUsd: 20 }, 19.9)).toBe(false);
    expect(budgetExceeded({ costUsd: 20, maxBudgetUsd: 20 }, 0)).toBe(true);
    expect(budgetExceeded({ costUsd: 0, maxBudgetUsd: 20 }, 20)).toBe(true);
  });
});

describe("costOf", () => {
  test("by model, cache included; an unknown one costs the most", () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
    expect(costOf("claude-haiku-4-5", usage)).toBe(6);
    expect(costOf("claude-sonnet-4-6", usage)).toBe(18);
    expect(costOf("claude-opus-4-6", usage)).toBe(30);
    expect(costOf("claude-opus-4-1", usage)).toBe(90);
    expect(costOf("", usage)).toBe(90);
    expect(costOf("claude-haiku-4-5", { cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 })).toBeCloseTo(2.1);
  });
});

const SSE = [
  `event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1000000,"output_tokens":1}}}\n\n`,
  `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n`,
  `event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":100000}}\n\n`,
];
const chunks = (text: string, size: number) =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) => new TextEncoder().encode(text.slice(i * size, (i + 1) * size)));

describe("metered", () => {
  const usageOf = (body: Stream.Stream<Uint8Array, string>, take = Infinity) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const usage = yield* Ref.make<Usage | null>(null);
        yield* metered(body, (tokens) => Ref.set(usage, tokens)).pipe(
          (stream) => (Number.isFinite(take) ? Stream.take(stream, take) : stream),
          Stream.runDrain,
          Effect.ignore,
        );
        return yield* Ref.get(usage);
      }),
    );

  test("a stream of events, however it is cut", async () => {
    for (const size of [1, 7, 1000]) {
      expect(await usageOf(Stream.fromIterable(chunks(SSE.join(""), size)))).toEqual({ input_tokens: 1_000_000, output_tokens: 100_000 });
    }
  });

  test("a whole JSON answer", async () => {
    const json = JSON.stringify({ content: [], usage: { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: null } });
    expect(await usageOf(Stream.fromIterable(chunks(json, 10)))).toEqual({ input_tokens: 5, output_tokens: 6 });
  });

  test("an answer given up before it said so is counted by its length", async () => {
    const usage = await usageOf(Stream.fromIterable([SSE[0] ?? "", "x".repeat(3_000), SSE[2] ?? ""].map((t) => new TextEncoder().encode(t))), 2);
    expect(usage?.input_tokens).toBe(1_000_000);
    expect(usage?.output_tokens).toBeGreaterThan(1_000);
    expect((await usageOf(Stream.fail("cut")))?.output_tokens).toBe(0);
  });
});

describe("handleLlm", () => {
  const scenario = <A, E>(
    granted: Partial<ProxyGrant>,
    play: (call: (path: string, init?: { readonly token?: string; readonly method?: string; readonly body?: BodyInit }) => Effect.Effect<{ status: number; text: string }>, seen: Ref.Ref<ReadonlyArray<string>>) => Effect.Effect<A, E, LlmUsage | Tenants>,
  ) =>
    Effect.gen(function* () {
      const seen = yield* Ref.make<ReadonlyArray<string>>([]);
      const upstream = layerUpstream((request, url) =>
        Ref.update(seen, (all) => [...all, `${url.pathname} ${request.headers["x-api-key"]}`]).pipe(
          Effect.as(new Response(SSE.join(""), { headers: { "content-type": "text/event-stream" } })),
        ),
      );
      const services = Layer.mergeAll(
        layerSessionsGranting(granted),
        layerTenantsMemory,
        upstream,
        Layer.succeed(AnthropicApi, { url: "https://anthropic.test/" }),
        Layer.effect(LlmUsage, Effect.map(makeMemoryStore, makeLlmUsage)),
      );
      return yield* Effect.gen(function* () {
        yield* (yield* Tenants).get("linear", "t1").setWorkspaceModelKey("sk-ant-real");
        const context = yield* Effect.context<AnthropicApi | HttpClient.HttpClient | LlmUsage | Sessions | Tenants>();
        return yield* play(
          (path, { token = "good", method = "POST", body = JSON.stringify({ model: "claude-haiku-4-5" }) } = {}) =>
            answer(
              handleLlm(
                webRequest(method, `https://sortie.test/llm/s1/v1/${path}`, {
                  headers: { "x-api-key": token },
                  ...(method === "POST" ? { body } : {}),
                }),
              ),
            ).pipe(Effect.provide(context)),
          seen,
        );
      }).pipe(Effect.provide(services));
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  test("forwards with the real key, and adds up what it cost until the budget is spent", () =>
    scenario({ maxBudgetUsd: 2 }, (call, seen) =>
      Effect.gen(function* () {
        expect(yield* call("messages")).toMatchObject({ status: 200, text: SSE.join("") });
        expect(yield* Ref.get(seen)).toEqual(["/v1/messages sk-ant-real"]);
        expect(yield* (yield* LlmUsage).spent(grant.sessionKey)).toBeCloseTo(1.5);
        expect((yield* call("messages")).status).toBe(200);
        const refused = yield* call("messages");
        expect(refused.status).toBe(400);
        expect(refused.text).toContain("budget of $2.00 is exhausted ($3.00 spent)");
        expect((yield* Ref.get(seen)).length).toBe(2);
      }),
    ));

  test("counting tokens costs nothing", () =>
    scenario({}, (call) =>
      Effect.gen(function* () {
        expect((yield* call("messages/count_tokens")).status).toBe(200);
        expect(yield* (yield* LlmUsage).spent(grant.sessionKey)).toBe(0);
      }),
    ));

  test("a subscription session, a wrong bearer, another path or a spent budget reaches nothing", async () => {
    const refused = (granted: Partial<ProxyGrant>, path: string, init?: { readonly token?: string; readonly method?: string }) =>
      scenario(granted, (call, seen) =>
        Effect.gen(function* () {
          const { status } = yield* call(path, init);
          expect(yield* Ref.get(seen)).toEqual([]);
          return status;
        }),
      );
    expect(await refused({ auth: "subscription" }, "messages")).toBe(403);
    expect(await refused({}, "messages", { token: "bad" })).toBe(401);
    expect(await refused({}, "files")).toBe(404);
    expect(await refused({}, "messages", { method: "GET" })).toBe(405);
    expect(await refused({ costUsd: 1 }, "messages")).toBe(400);
    expect(await refused({ tenantId: "keyless" }, "messages")).toBe(401);
  });

  test("a body that breaks off is not an empty one", () =>
    scenario({}, (call, seen) =>
      Effect.gen(function* () {
        const broken = new ReadableStream({ pull: (controller) => controller.error(new Error("cut")) });
        expect((yield* call("messages", { body: broken })).status).toBe(400);
        expect(yield* Ref.get(seen)).toEqual([]);
      }),
    ));
});
