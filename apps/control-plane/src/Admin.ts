/** `/admin`: the owner's Claude subscription token and its expiry. */
import { CLAUDE_CREDENTIAL, CredentialCooldowns, CredentialVault, Crypto, type DurableStore } from "@sortie/core";
import { Timing } from "@sortie/session";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/encoding/Base64";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { html, page, type SafeHtml } from "./Html.ts";
import * as Links from "./Links.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** `claude setup-token` tokens live a year. */
export const DEFAULT_TOKEN_DAYS = 365;
const FORM = "claude-token";
const MAX_FORM_CHARS = 10_000;

export interface AdminDeps {
  /** `None`: the page does not exist. */
  readonly password: Option.Option<Redacted.Redacted<string>>;
  readonly encryptionKey: Redacted.Redacted<string>;
}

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

/** Pure: the password of an HTTP Basic header. */
export const basicPassword = (authorization: string | undefined): string | undefined => {
  const encoded = /^Basic\s+(\S+)$/i.exec(authorization ?? "")?.[1];
  if (encoded === undefined) return undefined;
  const decoded = Encoding.decodeString(encoded);
  if (Result.isFailure(decoded)) return undefined;
  const colon = decoded.success.indexOf(":");
  return colon === -1 ? undefined : decoded.success.slice(colon + 1);
};

export type TokenForm =
  | { readonly _tag: "Set"; readonly token: Redacted.Redacted<string>; readonly label: string; readonly expiresAt: number }
  | { readonly _tag: "Clear" }
  | { readonly _tag: "Invalid"; readonly message: string };

/** Pure: what a submitted form asks for. */
export const parseTokenForm = (form: URLSearchParams, now: number): TokenForm => {
  if (form.get("action") === "clear") return { _tag: "Clear" };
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

const unauthorized = respond(html`<p class="err">Sign in with the admin password.</p>`, 401, {
  "www-authenticate": 'Basic realm="sortie admin", charset="UTF-8"',
});

export const handleAdmin = (
  deps: AdminDeps,
  request: HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, CredentialVault | CredentialCooldowns> =>
  Effect.gen(function* () {
    if (Option.isNone(deps.password)) return HttpServerResponse.text("not found", { status: 404 });
    const given = basicPassword(request.headers["authorization"]);
    if (given === undefined) return unauthorized;
    // Hashed first, so the comparison reveals no length.
    const [a, b] = yield* Effect.all([Crypto.sha256Hex(given), Crypto.sha256Hex(Redacted.value(deps.password.value))]);
    if (!Crypto.timingSafeEqual(a, b)) return unauthorized;

    const vault = yield* CredentialVault;
    const cooldowns = yield* CredentialCooldowns;
    const secret = Redacted.value(deps.encryptionKey);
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
        return respond(
          html`${notice}${describeToken(stored, now)}
${Option.isSome(cooldown) ? html`<p class="muted">Waiting for Claude's limit until ${new Date(cooldown.value.until).toISOString()}.</p>` : false}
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
    const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
    const form = new URLSearchParams(body.slice(0, MAX_FORM_CHARS));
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
      case "Set":
        yield* vault.setClaudeToken({ token: parsed.token, label: parsed.label, createdAt: now, expiresAt: parsed.expiresAt });
        // Another token has its own limits.
        yield* cooldowns.clear(CLAUDE_CREDENTIAL);
        return yield* render(html`<p class="ok">Token saved.</p>`);
    }
  }).pipe(
    Effect.catchTag("StoreError", (error: DurableStore.StoreError) =>
      Effect.logError("admin page: store failed", error).pipe(
        Effect.as(respond(html`<p class="err">Storage is unavailable. Try again.</p>`, 503)),
      ),
    ),
  );
