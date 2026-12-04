import { describe, expect, test } from "bun:test";
import { sessionKey, tenantKey } from "../src/index.ts";

const key = (tenantId: string, externalSessionId: string, source = "http") =>
  sessionKey({ source, tenantId, externalSessionId });

describe("sessionKey", () => {
  test("tenants never share a session", () => {
    expect(key("a", "s")).not.toBe(key("b", "s"));
  });

  test("no two refs collide, whatever their parts contain", () => {
    const parts = ["a", "a_b", "a-b", "a.b", "a:b", "a_-b", "_-", "_2d", "-", "é", "", "a_", "_a"];
    const keys = parts.flatMap((tenant) => parts.map((external) => key(tenant, external)));
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("is URL-safe", () => {
    expect(key("T0/../x", "C1:1712.5 é")).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(tenantKey("slack", "T:1")).toBe("slack_-T_3a1");
  });
});
