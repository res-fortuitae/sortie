import type { OAuthGrant } from "@sortie/core";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import type { TenantRpc } from "../src/Rpc.ts";
import { freshAccessToken, isUsable, needsRefresh, REFRESH_MARGIN_MS } from "../src/Tokens.ts";

const now = Date.now();

describe("needsRefresh", () => {
  test("refreshes within the margin, not before", () => {
    expect(needsRefresh({ accessToken: "a" }, now)).toBe(false);
    expect(needsRefresh({ accessToken: "a", expiresAt: now + REFRESH_MARGIN_MS + 1000 }, now)).toBe(false);
    expect(needsRefresh({ accessToken: "a", expiresAt: now + REFRESH_MARGIN_MS - 1000 }, now)).toBe(true);
    expect(isUsable({ accessToken: "a", expiresAt: now - 1 }, now)).toBe(false);
  });
});

/** Only the lease methods matter for `freshAccessToken`. */
const fakeTenant = () => {
  const leases = new Map<string, number>();
  const tenant = {
    beginRefresh: (subject: string, ttl: number) =>
      Effect.sync(() => {
        const until = leases.get(subject);
        if (until !== undefined && until > Date.now()) return false;
        leases.set(subject, Date.now() + ttl);
        return true;
      }),
    endRefresh: (subject: string) => Effect.sync(() => void leases.delete(subject)),
  } as unknown as TenantRpc;
  return { tenant, leases };
};

describe("freshAccessToken", () => {
  test("returns a fresh token without refreshing", async () => {
    const { tenant } = fakeTenant();
    let refreshed = 0;
    const token = await Effect.runPromise(
      freshAccessToken({
        tenant,
        subject: "install",
        read: Effect.succeed({ accessToken: "fresh", expiresAt: now + 3_600_000, refreshToken: "r" }),
        refresh: () => Effect.sync(() => (refreshed++, { accessToken: "x" })),
        save: () => Effect.void,
        missing: () => "missing",
      }),
    );
    expect(token).toBe("fresh");
    expect(refreshed).toBe(0);
  });

  test("refreshes an expiring grant under the lease and keeps the refresh token", async () => {
    const { tenant, leases } = fakeTenant();
    let stored: OAuthGrant = { accessToken: "old", expiresAt: now + 1000, refreshToken: "r1" };
    const token = await Effect.runPromise(
      freshAccessToken({
        tenant,
        subject: "install",
        read: Effect.sync(() => stored),
        refresh: (refreshToken) => Effect.succeed({ accessToken: `new-from-${refreshToken}`, expiresAt: now + 3_600_000 }),
        save: (grant) => Effect.sync(() => void (stored = grant)),
        missing: () => "missing",
      }),
    );
    expect(token).toBe("new-from-r1");
    expect(stored.refreshToken).toBe("r1");
    expect(leases.size).toBe(0); // lease released
  });

  test("a loser of the lease uses the still-valid token", async () => {
    const { tenant, leases } = fakeTenant();
    leases.set("install", Date.now() + 30_000);
    const token = await Effect.runPromise(
      freshAccessToken({
        tenant,
        subject: "install",
        read: Effect.succeed({ accessToken: "still-ok", expiresAt: now + 2 * 60_000, refreshToken: "r" }),
        refresh: () => Effect.die("must not refresh"),
        save: () => Effect.void,
        missing: () => "missing",
      }),
    );
    expect(token).toBe("still-ok");
  });

  test("the lease is released when the refresh fails", async () => {
    const { tenant, leases } = fakeTenant();
    const result = await Effect.runPromise(
      freshAccessToken({
        tenant,
        subject: "github:u1",
        read: Effect.succeed({ accessToken: "old", expiresAt: now + 1000, refreshToken: "r" }),
        refresh: () => Effect.fail("refresh rejected"),
        save: () => Effect.void,
        missing: () => "missing",
      }).pipe(Effect.flip),
    );
    expect(result).toBe("refresh rejected");
    expect(leases.size).toBe(0);
  });

  test("no grant fails with `missing`", async () => {
    const { tenant } = fakeTenant();
    const error = await Effect.runPromise(
      freshAccessToken({
        tenant,
        subject: "install",
        read: Effect.succeed(null),
        refresh: () => Effect.die("no"),
        save: () => Effect.void,
        missing: () => "missing",
      }).pipe(Effect.flip),
    );
    expect(error).toBe("missing");
  });
});
