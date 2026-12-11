import { describe, expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import { claimToken, MCP_TTL_MS, mintBearer, verifyBearer } from "../src/Tokens.ts";

const secret = Redacted.make("s".repeat(48));
const other = Redacted.make("o".repeat(48));

describe("derived secrets", () => {
  test("claim tokens are stable per task and differ across tasks and secrets", () => {
    expect(claimToken(secret, "12")).toBe(claimToken(secret, "12"));
    expect(claimToken(secret, "12")).not.toBe(claimToken(secret, "13"));
    expect(claimToken(secret, "12")).not.toBe(claimToken(other, "12"));
    expect(claimToken(secret, "12")).toHaveLength(43);
  });

  test("a bearer names exactly one dispatch and is deterministic for retries", () => {
    const issued = 1_000_000;
    const bearer = mintBearer(secret, "bd-abc:1:brief:alex", issued);
    expect(mintBearer(secret, "bd-abc:1:brief:alex", issued)).toBe(bearer);
    expect(verifyBearer(secret, `Bearer ${bearer}`, issued + 5)).toBe("bd-abc:1:brief:alex");
    expect(mintBearer(secret, "bd-abc:1:brief:planner", issued)).not.toBe(bearer);
  });

  test("tampering, other keys, expiry, and malformed headers fail", () => {
    const issued = 1_000_000;
    const bearer = mintBearer(secret, "dispatch-1", issued);
    const [id, expires, mac] = bearer.split(".") as [string, string, string];
    expect(verifyBearer(other, `Bearer ${bearer}`, issued)).toBeNull();
    expect(verifyBearer(secret, `Bearer ${Buffer.from("dispatch-2").toString("base64url")}.${expires}.${mac}`, issued)).toBeNull();
    expect(verifyBearer(secret, `Bearer ${id}.${Number(expires) + 1}.${mac}`, issued)).toBeNull();
    expect(verifyBearer(secret, `Bearer ${bearer}`, issued + MCP_TTL_MS)).toBeNull();
    expect(verifyBearer(secret, bearer, issued)).toBeNull();
    expect(verifyBearer(secret, null, issued)).toBeNull();
    expect(verifyBearer(secret, "Bearer a.b.c", issued)).toBeNull();
  });
});
