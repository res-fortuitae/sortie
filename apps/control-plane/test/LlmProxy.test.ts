import { describe, expect, test } from "bun:test";
import { budgetExceeded, parseLlmRoute, sessionTokenFrom, upstreamLlmHeaders } from "../src/LlmProxy.ts";

describe("parseLlmRoute", () => {
  test("maps /llm/<key>/v1/* to the upstream path", () => {
    expect(parseLlmRoute("/llm/linear_abc/v1/messages")).toEqual({ sessionKey: "linear_abc", path: "/v1/messages" });
    expect(parseLlmRoute("/llm/k/v1/messages/count_tokens")?.path).toBe("/v1/messages/count_tokens");
  });
  test("rejects anything outside /v1 and traversal", () => {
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
  test("refuses at or above the budget", () => {
    expect(budgetExceeded({ costUsd: 1, maxBudgetUsd: 20 })).toBe(false);
    expect(budgetExceeded({ costUsd: 20, maxBudgetUsd: 20 })).toBe(true);
    expect(budgetExceeded({ costUsd: 25, maxBudgetUsd: 20 })).toBe(true);
  });
});
