/** `/admin`: the owner's Claude subscription token, its expiry and its cooldown. */
import { CLAUDE_CREDENTIAL, CredentialCooldowns, CredentialVault } from "@sortie/core";
import { Timing } from "@sortie/session";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { adminAccess, CHALLENGE } from "./AdminAuth.ts";
import { BoatKey, boatKeyWarning } from "./BoatKey.ts";
import { type AdminPassword, EncryptionKey } from "./Config.ts";
import { html, page, type SafeHtml } from "./Html.ts";
import * as Links from "./Links.ts";
import { readForm } from "./Upstream.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** `claude setup-token` tokens live a year. */
export const DEFAULT_TOKEN_DAYS = 365;
const FORM = "claude-token";

export const isAdminPath = (pathname: string): boolean => pathname === "/admin";

const respond = (body: SafeHtml, status = 200, headers: Record<string, string> = {}) =>
  HttpServerResponse.text(page("Sortie admin", body), {
    status,
    contentType: "text/html; charset=utf-8",
    headers: {
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      ...headers,
    },
  });

export type TokenForm =
  | { readonly _tag: "Set"; readonly token: Redacted.Redacted<string>; readonly label: string; readonly expiresAt: number }
  | { readonly _tag: "Clear" }
  | { readonly _tag: "ClearCooldown" }
  | { readonly _tag: "Invalid"; readonly message: string };

/** Pure: what a submitted form asks for. */
export const parseTokenForm = (form: URLSearchParams, now: number): TokenForm => {
  if (form.get("action") === "clear") return { _tag: "Clear" };
  if (form.get("action") === "clear-cooldown") return { _tag: "ClearCooldown" };
  const token = (form.get("token") ?? "").trim();
  if (!/^sk-ant-oat[A-Za-z0-9_-]{20,}$/.test(token)) {
    return { _tag: "Invalid", message: "That is not a Claude subscription token (sk-ant-oat…, from `claude setup-token`)." };
  }
  const date = (form.get("expires") ?? "").trim();
  const expiresAt = date === "" ? now + DEFAULT_TOKEN_DAYS * DAY_MS : /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date) : Number.NaN;
  if (!Number.isFinite(expiresAt)) return { _tag: "Invalid", message: "The expiry date is not a date." };
  if (expiresAt <= now) return { _tag: "Invalid", message: "The expiry date has passed." };
  return { _tag: "Set", token: Redacted.make(token), label: (form.get("label") ?? "").trim().slice(0, 100) || "claude", expiresAt };
};

const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** What the page says about the stored token; never the token. */
export const describeToken = (
  token: { readonly label: string; readonly expiresAt: number | null } | "none" | "unreadable" | { readonly expiredAt: number },
  now: number,
): SafeHtml => {
  if (token === "none") return html`<p class="err">No token is stored: subscription agents cannot run.</p>`;
  if (token === "unreadable") return html`<p class="err">The stored token cannot be read (ENCRYPTION_KEY changed). Add it again.</p>`;
  if ("expiredAt" in token) return html`<p class="err">The token expired on ${isoDate(token.expiredAt)}. Add a new one.</p>`;
  if (token.expiresAt === null) return html`<p class="ok">Token "${token.label}" is in use; its expiry is unknown.</p>`;
  const left = token.expiresAt - now;
  const days = Math.ceil(left / DAY_MS);
  return left <= Timing.tokenWarningMs
    ? html`<p class="err">Token "${token.label}" expires in ${days} day(s), on ${isoDate(token.expiresAt)}. Run claude setup-token and replace it.</p>`
    : html`<p class="ok">Token "${token.label}" expires on ${isoDate(token.expiresAt)}.</p>`;
};

const unauthorized = respond(html`<p class="err">Sign in with the admin password.</p>`, 401, CHALLENGE);

export const handleAdmin = (
  request: HttpServerRequest,
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  AdminPassword | BoatKey | CredentialCooldowns | CredentialVault | EncryptionKey
> =>
  Effect.gen(function* () {
    const access = yield* adminAccess(request);
    if (access === "disabled") return HttpServerResponse.text("not found", { status: 404 });
    if (access === "refused") return unauthorized;

    const vault = yield* CredentialVault;
    const cooldowns = yield* CredentialCooldowns;
    const { expiresAt: boatKeyExpiresAt } = yield* BoatKey;
    const secret = Redacted.value((yield* EncryptionKey).key);
    const now = yield* Clock.currentTimeMillis;

    const render = (notice: SafeHtml | false, status = 200) =>
      Effect.gen(function* () {
        const stored = yield* vault.claudeToken.pipe(
          Effect.catchTags({
            MissingCredential: () => Effect.succeed("none" as const),
            CredentialUnreadable: () => Effect.succeed("unreadable" as const),
            CredentialExpired: ({ expiredAt }) => Effect.succeed({ expiredAt }),
          }),
        );
        const cooldown = yield* cooldowns.get(CLAUDE_CREDENTIAL);
        const csrf = yield* Links.sign(secret, "form", { form: FORM, exp: now + Links.ADMIN_LINK_TTL_MS });
        const boatKey = boatKeyWarning(boatKeyExpiresAt, now);
        return respond(
          html`${notice}${boatKey === null ? false : html`<p class="err">${boatKey}</p>`}${describeToken(stored, now)}
${
  Option.isSome(cooldown)
    ? html`<form method="post" action="/admin">
  <input type="hidden" name="csrf" value="${csrf}" />
  <p class="muted">Every session waits for Claude's limit until ${new Date(cooldown.value.until).toISOString()} (${cooldown.value.reason}).</p>
  <button class="secondary" name="action" value="clear-cooldown">Do not wait</button>
</form>`
    : false
}
<form method="post" action="/admin">
  <input type="hidden" name="csrf" value="${csrf}" />
  <p><strong>Claude subscription token</strong></p>
  <p class="muted">From claude setup-token. Running sessions keep the one they started with.</p>
  <input type="password" name="token" placeholder="sk-ant-oat01-…" autocomplete="off" />
  <input type="text" name="label" placeholder="Label" autocomplete="off" />
  <input type="text" name="expires" placeholder="Expiry, YYYY-MM-DD (default: ${isoDate(now + DEFAULT_TOKEN_DAYS * DAY_MS)})" autocomplete="off" />
  <button name="action" value="set">Save token</button>
  <button class="secondary" name="action" value="clear">Remove</button>
</form>`,
          status,
        );
      });

    if (request.method === "GET") return yield* render(false);
    if (request.method !== "POST") return respond(html`<p class="err">Method not allowed.</p>`, 405);
    const form = yield* readForm(request);
    if (!(yield* Links.verifyForm(secret, form.get("csrf") ?? "", FORM))) {
      return yield* render(html`<p class="err">The form expired. Try again.</p>`, 403);
    }
    const parsed = parseTokenForm(form, now);
    switch (parsed._tag) {
      case "Invalid":
        return yield* render(html`<p class="err">${parsed.message}</p>`, 400);
      case "Clear":
        yield* vault.clearClaudeToken;
        return yield* render(html`<p class="ok">Token removed.</p>`);
      case "ClearCooldown":
        yield* cooldowns.clear(CLAUDE_CREDENTIAL);
        return yield* render(html`<p class="ok">Sessions no longer wait.</p>`);
      case "Set":
        yield* vault.setClaudeToken({ token: parsed.token, label: parsed.label, createdAt: now, expiresAt: parsed.expiresAt });
        // Another token has its own limits.
        yield* cooldowns.clear(CLAUDE_CREDENTIAL);
        return yield* render(html`<p class="ok">Token saved.</p>`);
    }
  }).pipe(
    Effect.catchTags({
      StoreError: (error) =>
        Effect.logError("admin page: store failed", error).pipe(
          Effect.as(respond(html`<p class="err">Storage is unavailable. Try again.</p>`, 503)),
        ),
      BodyTooLarge: () => Effect.succeed(respond(html`<p class="err">The form is too large.</p>`, 413)),
      BodyUnreadable: () => Effect.succeed(respond(html`<p class="err">The form broke off. Try again.</p>`, 400)),
    }),
  );
