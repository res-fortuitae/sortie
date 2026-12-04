/**
 * Cross-checks against Linear's OFFICIAL SDK (`@linear/sdk@102`,
 * `@linear/sdk/webhooks`) and Linear's published developer docs.
 *
 * Webhook signing — `LinearWebhookClient` (`dist/webhooks-*.mjs`):
 *   - header `linear-signature` (`LINEAR_WEBHOOK_SIGNATURE_HEADER`);
 *   - lower-case hex HMAC-SHA256 of the raw body bytes with the webhook secret,
 *     compared byte-for-byte (`timingSafeEqual`);
 *   - freshness from the SIGNED body field `webhookTimestamp`
 *     (`LINEAR_WEBHOOK_TS_FIELD`, ms since epoch) only; the `linear-timestamp`
 *     header is "Deprecated and ignored";
 *   - rejected iff `Math.abs(Date.now() - webhookTimestamp) > 60_000`.
 *
 * Both directions are tested: payloads signed by our fake
 * (`apps/fakes/src/linear-webhook.ts`) verify with the SDK, and payloads signed
 * the SDK's way are accepted by `decodeWebhook`, with identical accept/reject
 * decisions across the timestamp window.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  LINEAR_WEBHOOK_SIGNATURE_HEADER,
  LINEAR_WEBHOOK_TS_FIELD,
  LINEAR_WEBHOOK_TS_HEADER,
  LinearWebhookClient,
} from "@linear/sdk/webhooks";
import type { AgentSessionEventWebhookPayload, LinearWebhookPayload } from "@linear/sdk/webhooks";
import { TenantTokens } from "@sortie/core";
import type { InboundEvent, LinearSettings } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { decodeWebhook, LinearIntegration, layerLinear, MAX_SKEW_MS, OAUTH_SCOPES } from "../src/index.ts";
import { allowing } from "./Owner.ts";
import { fakeHttp } from "./FakeHttp.ts";

const owner = allowing("user-1");
const SECRET = "lin_wh_contract_secret";
const NOW = Date.UTC(2026, 10, 18, 12, 0, 0);

afterEach(() => setSystemTime());

// --- the fake (loaded at runtime: outside this package's tsc project) -------

interface FakesWebhook {
  readonly buildAgentSessionEvent: (options: {
    readonly action: "created" | "prompted" | "stop";
    readonly sessionId: string;
    readonly organizationId: string;
    readonly text?: string;
    readonly now?: number;
  }) => { readonly webhookTimestamp: number };
  readonly signedAgentSessionEvent: (
    secret: string,
    options: { readonly action: "created" | "prompted" | "stop"; readonly sessionId: string; readonly organizationId: string; readonly text?: string; readonly now?: number },
  ) => Promise<{ readonly body: string; readonly headers: Record<string, string> }>;
}
const loadFakes = async (): Promise<FakesWebhook> =>
  (await import(new URL("../../../apps/fakes/src/linear-webhook.ts", import.meta.url).href)) as FakesWebhook;

// --- helpers ----------------------------------------------------------------

/** Signs exactly as Linear does (and as the SDK verifies): hex HMAC-SHA256 of the raw body. */
const linearSign = (body: string | Buffer) => createHmac("sha256", SECRET).update(body).digest("hex");

const sdkAccepts = (body: string, signature: string): boolean => {
  try {
    return new LinearWebhookClient(SECRET).verify(Buffer.from(body), signature);
  } catch {
    return false;
  }
};

const oursAccepts = async (body: string, headers: Record<string, string>) => {
  const exit = await Effect.runPromiseExit(
    decodeWebhook(SECRET, { method: "POST", url: new URL("https://worker.test/hooks/linear"), headers: new Headers(headers), body }),
  );
  return Exit.isSuccess(exit) ? { ok: true as const, events: exit.value } : { ok: false as const, events: [] as ReadonlyArray<InboundEvent> };
};

const minimalPayload = (webhookTimestamp: unknown): Record<string, unknown> => ({
  type: "AgentSessionEvent",
  action: "created",
  organizationId: "org-1",
  appUserId: "app-user",
  oauthClientId: "client",
  webhookId: "wh-1",
  createdAt: new Date(NOW).toISOString(),
  webhookTimestamp,
  agentSession: {
    id: "sess-1",
    type: "commentThread",
    status: "pending",
    appUserId: "app-user",
    organizationId: "org-1",
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
  },
});

// ---------------------------------------------------------------------------

describe("SDK constants match what we read/send", () => {
  test("header name and signed timestamp field", () => {
    expect(LINEAR_WEBHOOK_SIGNATURE_HEADER).toBe("linear-signature");
    expect(LINEAR_WEBHOOK_TS_FIELD).toBe("webhookTimestamp");
    // We never rely on the (SDK-ignored) timestamp header.
    expect(LINEAR_WEBHOOK_TS_HEADER).toBe("linear-timestamp");
    expect(MAX_SKEW_MS).toBe(60_000);
  });
});

describe("fake-signed payloads verify with Linear's official verifier", () => {
  for (const action of ["created", "prompted", "stop"] as const) {
    test(action, async () => {
      setSystemTime(new Date(NOW));
      const fakes = await loadFakes();
      const signed = await fakes.signedAgentSessionEvent(SECRET, {
        action,
        sessionId: "sess-1",
        organizationId: "org-1",
        text: "héllo ✓ — unicode survives",
      });
      // Header name as the SDK reads it (Headers are case-insensitive; the fake sends it lower-case).
      expect(Object.keys(signed.headers)).toContain(LINEAR_WEBHOOK_SIGNATURE_HEADER);
      const signature = signed.headers[LINEAR_WEBHOOK_SIGNATURE_HEADER]!;
      expect(signature).toMatch(/^[0-9a-f]{64}$/);
      expect(new LinearWebhookClient(SECRET).verify(Buffer.from(signed.body), signature)).toBe(true);

      // Full official Fetch handler path (method, header lookup, body read, dispatch by `type`).
      const client = new LinearWebhookClient(SECRET);
      const handler = client.createHandler();
      const received: LinearWebhookPayload[] = [];
      handler.on("AgentSessionEvent", (p: AgentSessionEventWebhookPayload) => void received.push(p as LinearWebhookPayload));
      const res = await handler(new Request("https://worker.test/hooks/linear", { method: "POST", headers: signed.headers, body: signed.body }));
      expect(res.status).toBe(200);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ type: "AgentSessionEvent", action: action === "stop" ? "prompted" : action });

      // ...and our decoder accepts the very same bytes.
      expect((await oursAccepts(signed.body, signed.headers)).ok).toBe(true);
    });
  }
});

describe("Linear-signed payloads are accepted by decodeWebhook", () => {
  test("Linear's header casing (`Linear-Signature`), raw-body hex HMAC, non-ASCII body", async () => {
    setSystemTime(new Date(NOW));
    const body = JSON.stringify({ ...minimalPayload(NOW), promptContext: "<issue>naïve 日本語 🚀</issue>" });
    const sig = linearSign(Buffer.from(body, "utf8"));
    expect(sdkAccepts(body, sig)).toBe(true);
    const ours = await oursAccepts(body, { "Linear-Signature": sig, "Content-Type": "application/json; charset=utf-8" });
    expect(ours.ok).toBe(true);
    expect(ours.events[0]?._tag).toBe("SessionStarted");
  });

  test("tampered body / wrong secret / base64 signature rejected by both", async () => {
    setSystemTime(new Date(NOW));
    const body = JSON.stringify(minimalPayload(NOW));
    const sig = linearSign(body);
    const tampered = body.replace("org-1", "org-2");
    expect(sdkAccepts(tampered, sig)).toBe(false);
    expect((await oursAccepts(tampered, { "linear-signature": sig })).ok).toBe(false);
    const wrong = createHmac("sha256", "other").update(body).digest("hex");
    expect(sdkAccepts(body, wrong)).toBe(false);
    expect((await oursAccepts(body, { "linear-signature": wrong })).ok).toBe(false);
    const b64 = createHmac("sha256", SECRET).update(body).digest("base64");
    expect(sdkAccepts(body, b64)).toBe(false);
    expect((await oursAccepts(body, { "linear-signature": b64 })).ok).toBe(false);
    // Missing header.
    expect((await oursAccepts(body, {})).ok).toBe(false);
  });

  test("known, deliberate difference: upper-case hex", async () => {
    // Linear always sends lower-case hex (Node `digest("hex")`). The SDK compares
    // bytes exactly and would reject upper-case; `Crypto.verifyHmacSha256Hex`
    // lower-cases first. Strictly more lenient, same secret required: harmless.
    setSystemTime(new Date(NOW));
    const body = JSON.stringify(minimalPayload(NOW));
    const upper = linearSign(body).toUpperCase();
    expect(sdkAccepts(body, upper)).toBe(false);
    expect((await oursAccepts(body, { "linear-signature": upper })).ok).toBe(true);
  });

  test("signature over the raw bytes, not a re-serialisation", async () => {
    setSystemTime(new Date(NOW));
    // Same JSON value, different bytes (whitespace): signature is per-byte.
    const pretty = JSON.stringify(minimalPayload(NOW), null, 2);
    const compactSig = linearSign(JSON.stringify(minimalPayload(NOW)));
    expect(sdkAccepts(pretty, compactSig)).toBe(false);
    expect((await oursAccepts(pretty, { "linear-signature": compactSig })).ok).toBe(false);
    expect(sdkAccepts(pretty, linearSign(pretty))).toBe(true);
    expect((await oursAccepts(pretty, { "linear-signature": linearSign(pretty) })).ok).toBe(true);
  });

  test("the deprecated `linear-timestamp` header is ignored by both", async () => {
    setSystemTime(new Date(NOW));
    const stale = JSON.stringify(minimalPayload(NOW - 10 * 60_000));
    const headers = { "linear-signature": linearSign(stale), "linear-timestamp": String(NOW) };
    expect(sdkAccepts(stale, headers["linear-signature"])).toBe(false);
    expect((await oursAccepts(stale, headers)).ok).toBe(false);
  });
});

describe("timestamp window: identical decisions to the SDK", () => {
  const cases: ReadonlyArray<readonly [string, unknown]> = [
    ["now", NOW],
    ["-60s (edge, inclusive)", NOW - 60_000],
    ["+60s (edge, inclusive)", NOW + 60_000],
    ["-60.001s", NOW - 60_001],
    ["+60.001s", NOW + 60_001],
    ["fractional ms (Float)", NOW - 1234.5],
    ["seconds instead of ms", Math.floor(NOW / 1000)],
    ["ISO string", new Date(NOW).toISOString()],
    ["numeric string", String(NOW)],
    ["null", null],
    ["missing", undefined],
  ];
  for (const [name, ts] of cases) {
    test(name, async () => {
      setSystemTime(new Date(NOW));
      const payload = minimalPayload(ts);
      if (ts === undefined) delete payload["webhookTimestamp"];
      const body = JSON.stringify(payload);
      const sig = linearSign(body);
      const sdk = sdkAccepts(body, sig);
      const ours = (await oursAccepts(body, { "linear-signature": sig })).ok;
      expect({ name, ours }).toEqual({ name, ours: sdk });
    });
  }

  test("fake-built payloads carry ms timestamps the SDK accepts (and rejects once stale)", async () => {
    const fakes = await loadFakes();
    setSystemTime(new Date(NOW));
    expect(fakes.buildAgentSessionEvent({ action: "created", sessionId: "s", organizationId: "o" }).webhookTimestamp).toBe(NOW);
    const signed = await fakes.signedAgentSessionEvent(SECRET, { action: "created", sessionId: "s", organizationId: "o" });
    setSystemTime(new Date(NOW + 61_000));
    const sig = signed.headers[LINEAR_WEBHOOK_SIGNATURE_HEADER]!;
    expect(sdkAccepts(signed.body, sig)).toBe(false);
    expect((await oursAccepts(signed.body, signed.headers)).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// OAuth scopes / actor
//
// `@linear/sdk@102` exposes no scope or actor constants (its `oauth` entry only
// exports DPoP helpers), so these are asserted against Linear's published docs,
// fetched 2026-11-18:
//
// https://linear.app/developers/agents
//   "add the `actor=app` parameter to switch to an app installation rather than
//    requesting authentication as the installing user."
//   `app:assignable` — "Allow the app to be assigned as a delegate on issues."
//   `app:mentionable` — "Allow the app to be mentioned in issues, documents, and
//    other editor surfaces."
//   These are "optional and must be requested through the use of two new
//   additional scopes", "added to the `scope` query parameter".
//   "integrations using the `actor=app` mode are not able to also request
//   `admin` scope."
//
// https://linear.app/developers/oauth-2-0-authentication
//   authorize: `client_id` (required), `redirect_uri` (required),
//   `response_type=code` (required), `scope` "(required) Comma separated list of
//   scopes" (example `scope=read,write`), `state` (recommended),
//   `prompt=consent` (optional), `actor` (`app` — "Resources are created as the
//   application"). The token response's `scope` is space-separated
//   (`"scope": "read write"`).
// ---------------------------------------------------------------------------

const DOCUMENTED_SCOPES = new Set([
  "read",
  "write",
  "issues:create",
  "comments:create",
  "timeSchedule:write",
  "admin",
  "app:assignable",
  "app:mentionable",
]);
const DOCUMENTED_AUTHORIZE_PARAMS = new Set([
  "client_id",
  "redirect_uri",
  "response_type",
  "scope",
  "state",
  "prompt",
  "actor",
  "code_challenge",
  "code_challenge_method",
]);

describe("OAuth install vs Linear's docs", () => {
  test("OAUTH_SCOPES: comma-separated, documented, includes both agent scopes, no admin with actor=app", () => {
    expect(OAUTH_SCOPES).not.toMatch(/\s/);
    const scopes = OAUTH_SCOPES.split(",");
    for (const s of scopes) expect(DOCUMENTED_SCOPES.has(s)).toBe(true);
    expect(scopes).toContain("app:assignable");
    expect(scopes).toContain("app:mentionable");
    expect(scopes).not.toContain("admin");
  });

  test("authorize URL: only documented params, required ones present, actor=app", async () => {
    const settings: LinearSettings = {
      clientId: "lin-client",
      clientSecret: Redacted.make("x"),
      webhookSecret: Redacted.make("x"),
      apiUrl: "https://api.linear.app",
      authorizeUrl: "https://linear.app/oauth/authorize",
    };
    const tokens = Layer.succeed(TenantTokens)({ accessToken: () => Effect.succeed("tok") });
    const href = await Effect.runPromise(
      Effect.gen(function* () {
        const l = yield* LinearIntegration;
        return l.install!.authorizeUrl({ redirectUri: "https://worker.test/install/linear/callback", state: "st" });
      }).pipe(
        Effect.provide(
          layerLinear(settings).pipe(Layer.provide(Layer.mergeAll(fakeHttp(() => new Response(null, { status: 500 })).layer, tokens, owner))),
        ),
      ),
    );
    const url = new URL(href);
    expect(`${url.origin}${url.pathname}`).toBe("https://linear.app/oauth/authorize");
    for (const k of url.searchParams.keys()) expect(DOCUMENTED_AUTHORIZE_PARAMS.has(k)).toBe(true);
    for (const k of ["client_id", "redirect_uri", "response_type", "scope"]) expect(url.searchParams.get(k)).toBeTruthy();
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("actor")).toBe("app");
    expect(url.searchParams.get("scope")).toBe(OAUTH_SCOPES);
    // Serialised with a literal comma separator, as in Linear's example (`scope=read,write`): URLSearchParams
    // encodes `,` as %2C and `:` as %3A, which decode identically server-side.
    expect(decodeURIComponent(url.search)).toContain(`scope=${OAUTH_SCOPES}`);
  });
});
