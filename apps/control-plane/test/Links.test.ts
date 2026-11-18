import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Links from "../src/Links.ts";

const SECRET = "test-secret";
const now = Date.now();

describe("settings-link claims", () => {
  test("round-trip user claims, including the session key", async () => {
    const url = await Effect.runPromise(
      Links.settingsUrl(SECRET, "http://localhost:1337/", {
        source: "linear",
        tenantId: "org_1",
        userId: "user_1",
        sessionKey: "linear_s1",
      }),
    );
    expect(url.startsWith("http://localhost:1337/settings?t=")).toBe(true);
    const token = new URL(url).searchParams.get("t")!;
    const claims = await Effect.runPromise(Links.verifyUser(SECRET, token, "settings"));
    expect(claims).toMatchObject({ source: "linear", tenantId: "org_1", userId: "user_1", sessionKey: "linear_s1" });
    expect(claims!.exp).toBeGreaterThan(now + Links.SETTINGS_LINK_TTL_MS - 60_000);
  });

  test("without a session key the claim is absent", async () => {
    const token = await Effect.runPromise(
      Links.sign(SECRET, "settings", { source: "http", tenantId: "t", userId: "u", exp: now + 60_000 }),
    );
    const claims = await Effect.runPromise(Links.verifyUser(SECRET, token, "settings"));
    expect(claims && "sessionKey" in claims).toBe(false);
  });

  test("tokens are bound to their purpose", async () => {
    const token = await Effect.runPromise(
      Links.sign(SECRET, "github", { source: "linear", tenantId: "o", userId: "u", exp: now + 60_000 }),
    );
    expect(await Effect.runPromise(Links.verifyUser(SECRET, token, "settings"))).toBeUndefined();
    expect(await Effect.runPromise(Links.verifyUser(SECRET, token, "github"))).toBeDefined();
    expect(await Effect.runPromise(Links.verifyAdmin(SECRET, token))).toBeUndefined();
    expect(await Effect.runPromise(Links.verifyInstall(SECRET, token))).toBeUndefined();
  });

  test("expired, tampered and foreign-key tokens are rejected", async () => {
    const expired = await Effect.runPromise(
      Links.sign(SECRET, "settings", { source: "s", tenantId: "t", userId: "u", exp: now - 1 }),
    );
    expect(await Effect.runPromise(Links.verifyUser(SECRET, expired, "settings"))).toBeUndefined();

    const valid = await Effect.runPromise(
      Links.sign(SECRET, "settings", { source: "s", tenantId: "t", userId: "u", exp: now + 60_000 }),
    );
    const [payload, sig] = valid.split(".");
    const forged = `${payload}x.${sig}`;
    expect(await Effect.runPromise(Links.verifyUser(SECRET, forged, "settings"))).toBeUndefined();
    expect(await Effect.runPromise(Links.verifyUser("other-secret", valid, "settings"))).toBeUndefined();
    expect(await Effect.runPromise(Links.verifyUser(SECRET, "garbage", "settings"))).toBeUndefined();
  });

  test("admin and install claims", async () => {
    const admin = await Effect.runPromise(Links.sign(SECRET, "admin", { source: "linear", tenantId: "o", exp: now + 1000 }));
    expect(await Effect.runPromise(Links.verifyAdmin(SECRET, admin))).toMatchObject({ source: "linear", tenantId: "o" });
    const install = await Effect.runPromise(Links.sign(SECRET, "install", { source: "linear", exp: now + 1000 }));
    expect(await Effect.runPromise(Links.verifyInstall(SECRET, install))).toMatchObject({ source: "linear" });
  });
});
