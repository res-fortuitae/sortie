/**
 * Minimal server-rendered pages (no frameworks, every value escaped):
 *
 *   GET  /integrations/<id>/install       → redirect to the app's OAuth consent (owner only)
 *   GET  /integrations/<id>/callback      → store the install grant; workspace-key form (owner only)
 *   POST /integrations/<id>/workspace-key → set / clear the workspace Anthropic key (owner only)
 *   GET  /settings?t=<signed>             → personal Anthropic key + "Link GitHub"
 *   POST /settings                        → set / clear the personal key, unlink GitHub
 *   GET  /github/callback                 → store the user's GitHub grant + identity
 *
 * Saving a credential for a session that waits on one (`sessionKey` claim)
 * resumes it.
 */
import { Integrations, SessionKey } from "@sortie/core";
import { GitHub } from "@sortie/github";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { adminAccess, CHALLENGE } from "./AdminAuth.ts";
import { type AdminPassword, EncryptionKey, InstallPolicy, PublicOrigin } from "./Config.ts";
import { html, page, raw, type SafeHtml } from "./Html.ts";
import { InstallFlows } from "./InstallFlows.ts";
import * as Links from "./Links.ts";
import { Sessions, type TenantRpc, Tenants } from "./Rpc.ts";
import { readForm, requestUrl } from "./Upstream.ts";

const respond = (title: string, body: SafeHtml, status = 200, headers: Record<string, string> = {}) =>
  HttpServerResponse.text(page(title, body), {
    status,
    contentType: "text/html; charset=utf-8",
    headers: { "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer", ...headers },
  });

const problem = (message: string, status = 400) => respond("Something went wrong", html`<p class="err">${message}</p>`, status);

/** API keys (`api_key` agents only); the subscription token belongs on `/admin`. */
export const validateAnthropicKey = (key: string): string | undefined => {
  const trimmed = key.trim();
  if (trimmed.length < 20) return "That does not look like an Anthropic API key.";
  if (/^sk-ant-oat/i.test(trimmed)) {
    return "That is a Claude subscription token. The owner adds it on /admin; here goes an API key from the Anthropic Console.";
  }
  if (/\s/.test(trimmed)) return "API keys cannot contain spaces.";
  return undefined;
};

export const isPagePath = (pathname: string): boolean =>
  pathname === "/settings" || pathname === "/github/callback" || /^\/integrations\/[^/]+\/[^/]+$/.test(pathname);

export type PageServices =
  | AdminPassword
  | EncryptionKey
  | GitHub
  | InstallFlows
  | InstallPolicy
  | Integrations
  | PublicOrigin
  | Sessions
  | Tenants;

const decodeSessionKey = Schema.decodeOption(SessionKey);

const pages = Effect.fnUntraced(function* (request: HttpServerRequest) {
  const integrations = yield* Integrations;
  const installs = yield* InstallFlows;
  const policy = yield* InstallPolicy;
  const github = yield* GitHub;
  const sessions = yield* Sessions;
  const tenants = yield* Tenants;
  const secret = Redacted.value((yield* EncryptionKey).key);
  const url = requestUrl(request);
  const base = (yield* PublicOrigin).resolve(url.origin);

  const resumeIfWaiting = (sessionKey: string | undefined) =>
    Option.match(decodeSessionKey(sessionKey ?? ""), {
      onNone: () => Effect.void,
      onSome: (key) =>
        sessions
          .get(key)
          .resume()
          .pipe(Effect.catch((error) => Effect.logWarning("resume failed", error))),
    });

  // ── /integrations/<id>/… ──

  const workspaceKeyForm = (adminToken: string, id: string, status: { tenantName: string | null; hasWorkspaceKey: boolean }) => html`
<form method="post" action="/integrations/${id}/workspace-key">
  <input type="hidden" name="t" value="${adminToken}" />
  <p>Workspace Anthropic API key for <strong>${status.tenantName ?? "this workspace"}</strong>
  ${status.hasWorkspaceKey ? raw('<span class="ok">(set)</span>') : raw('<span class="muted">(not set)</span>')}</p>
  <p class="muted">Used for every member who has not added a personal key.</p>
  <input type="password" name="key" placeholder="sk-ant-api03-…" autocomplete="off" />
  <button name="action" value="set">Save workspace key</button>
  ${status.hasWorkspaceKey ? raw('<button class="secondary" name="action" value="clear">Remove</button>') : false}
</form>`;

  const integrationRoute = (id: string, action: string) =>
    Effect.gen(function* () {
      if (!integrations.get(id)) return problem(`Unknown integration "${id}".`, 404);
      switch (yield* adminAccess(request)) {
        case "disabled":
          return problem("Apps are installed by the owner: set ADMIN_PASSWORD first.", 403);
        case "refused":
          return respond("Sign in", html`<p class="err">Sign in with the admin password.</p>`, 401, CHALLENGE);
      }
      const install = installs.get(id);
      const redirectUri = `${base}/integrations/${id}/callback`;

      if (action === "install" && request.method === "GET") {
        if (!install) return problem(`${id} has no install flow.`, 404);
        const state = yield* Links.sign(secret, "install", { source: id, exp: (yield* Clock.currentTimeMillis) + Links.OAUTH_STATE_TTL_MS });
        return HttpServerResponse.redirect(install.authorizeUrl({ redirectUri, state }));
      }

      if (action === "callback" && request.method === "GET") {
        if (!install) return problem(`${id} has no install flow.`, 404);
        const error = url.searchParams.get("error");
        if (error) return problem(`The install was not completed: ${error}`);
        const claims = yield* Links.verifyInstall(secret, url.searchParams.get("state") ?? "");
        if (!claims || claims.source !== id) return problem("This install link expired. Start the install again.");
        const code = url.searchParams.get("code");
        if (!code) return problem("Missing OAuth code.");
        const result = yield* install.complete({ redirectUri, code }).pipe(Effect.result);
        if (result._tag === "Failure") return problem(`Could not complete the install: ${result.failure.message}`, 502);
        const { tenantId, tenantName, grant } = result.success;
        if (!policy.allows(id, tenantId)) {
          yield* Effect.logWarning(`install of ${id} in ${tenantId} refused`);
          return problem(
            `Workspace "${tenantName}" (${tenantId}) is not one of the owner's. Add its id to OWNER_LINEAR_ORGANIZATION_IDS, deploy, and install again.`,
            403,
          );
        }
        const tenant = tenants.get(id, tenantId);
        yield* tenant.saveInstall({ grant, tenantName });
        const status = yield* tenant.status();
        const adminToken = yield* Links.sign(secret, "admin", { source: id, tenantId, exp: (yield* Clock.currentTimeMillis) + Links.ADMIN_LINK_TTL_MS });
        return respond(
          "Installed",
          html`<p class="ok">The agent is installed in <strong>${tenantName}</strong>.</p>
${workspaceKeyForm(adminToken, id, status)}`,
        );
      }

      if (action === "workspace-key" && request.method === "POST") {
        const form = yield* readForm(request);
        const adminToken = form.get("t") ?? "";
        const claims = yield* Links.verifyAdmin(secret, adminToken);
        if (!claims || claims.source !== id || !policy.allows(id, claims.tenantId)) return problem("This admin link expired. Reinstall the app to get a new one.", 403);
        const tenant = tenants.get(claims.source, claims.tenantId);
        let notice: SafeHtml;
        if (form.get("action") === "clear") {
          yield* tenant.setWorkspaceModelKey(null);
          notice = html`<p class="ok">Workspace key removed.</p>`;
        } else {
          const key = (form.get("key") ?? "").trim();
          const invalid = validateAnthropicKey(key);
          if (invalid) {
            notice = html`<p class="err">${invalid}</p>`;
          } else {
            yield* tenant.setWorkspaceModelKey(key);
            notice = html`<p class="ok">Workspace key saved.</p>`;
          }
        }
        const status = yield* tenant.status();
        return respond("Workspace settings", html`${notice}${workspaceKeyForm(adminToken, id, status)}`);
      }

      return problem("Not found.", 404);
    });

  // ── /settings ──

  const githubLinkUrl = (claims: Links.UserClaims) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => Links.sign(secret, "github", { ...claims, exp: now + Links.OAUTH_STATE_TTL_MS })),
      Effect.map((state) => github.userAuthorizeUrl({ redirectUri: `${base}/github/callback`, state })),
    );

  const settingsPage = (token: string, claims: Links.UserClaims, tenant: TenantRpc, notice?: SafeHtml) =>
    Effect.gen(function* () {
      const status = yield* tenant.userStatus(claims.userId);
      const link = yield* githubLinkUrl(claims);
      const github = status.github;
      return respond(
        "Sortie settings",
        html`${notice ?? false}
<form method="post" action="/settings">
  <input type="hidden" name="t" value="${token}" />
  <p><strong>Personal Anthropic API key</strong>
  ${status.hasPersonalKey ? raw('<span class="ok">(set)</span>') : raw('<span class="muted">(not set)</span>')}</p>
  <p class="muted">Overrides the workspace key${status.hasWorkspaceKey ? "" : " (none is set)"} for sessions you start. Only agents that bill an API key use it; create one in the Anthropic Console.</p>
  <input type="password" name="key" placeholder="sk-ant-api03-…" autocomplete="off" />
  <button name="action" value="set">Save key</button>
  ${status.hasPersonalKey ? raw('<button class="secondary" name="action" value="clear">Remove</button>') : false}
</form>
<form method="post" action="/settings">
  <input type="hidden" name="t" value="${token}" />
  <p><strong>GitHub</strong></p>
  ${
    github
      ? html`<p>Linked as <strong>${github.login}</strong>. Pull requests and commits are authored as you.</p>
  <button class="secondary" name="action" value="unlink-github">Unlink GitHub</button>`
      : html`<p class="muted">Not linked: the app bot authors pull requests and credits you as co-author.</p>
  <a class="button" href="${link}">Link GitHub</a>`
  }
</form>`,
      );
    });

  const settingsRoute = Effect.gen(function* () {
    if (request.method === "GET") {
      const token = url.searchParams.get("t") ?? "";
      const claims = yield* Links.verifyUser(secret, token, "settings");
      if (!claims) return problem("This settings link is invalid or expired. Ask the agent for a new one.", 403);
      return yield* settingsPage(token, claims, tenants.get(claims.source, claims.tenantId));
    }
    if (request.method !== "POST") return problem("Method not allowed.", 405);
    const form = yield* readForm(request);
    const token = form.get("t") ?? "";
    const claims = yield* Links.verifyUser(secret, token, "settings");
    if (!claims) return problem("This settings link is invalid or expired. Ask the agent for a new one.", 403);
    const tenant = tenants.get(claims.source, claims.tenantId);
    const action = form.get("action");
    let notice: SafeHtml;
    if (action === "clear") {
      yield* tenant.setUserModelKey(claims.userId, null);
      notice = html`<p class="ok">Personal key removed.</p>`;
    } else if (action === "unlink-github") {
      yield* tenant.clearGitHub(claims.userId);
      notice = html`<p class="ok">GitHub unlinked.</p>`;
    } else {
      const key = (form.get("key") ?? "").trim();
      const invalid = validateAnthropicKey(key);
      if (invalid) {
        notice = html`<p class="err">${invalid}</p>`;
      } else {
        yield* tenant.setUserModelKey(claims.userId, key);
        yield* resumeIfWaiting(claims.sessionKey);
        notice = html`<p class="ok">Key saved.${claims.sessionKey ? " Your session is starting." : ""}</p>`;
      }
    }
    return yield* settingsPage(token, claims, tenant, notice);
  });

  // ── /github/callback ──

  const githubCallback = Effect.gen(function* () {
    const error = url.searchParams.get("error");
    if (error) return problem(`GitHub was not linked: ${error}`);
    const claims = yield* Links.verifyUser(secret, url.searchParams.get("state") ?? "", "github");
    if (!claims) return problem("This GitHub link expired. Open the settings link again.", 403);
    const code = url.searchParams.get("code");
    if (!code) return problem("Missing OAuth code.");
    const linked = yield* Effect.gen(function* () {
      const grant = yield* github.exchangeUserCode({ code, redirectUri: `${base}/github/callback` });
      const user = yield* github.getAuthenticatedUser(grant.accessToken);
      return { grant, user };
    }).pipe(Effect.result);
    if (linked._tag === "Failure") return problem(`Could not link GitHub: ${linked.failure.message}`, 502);
    const { grant, user } = linked.success;
    const tenant = tenants.get(claims.source, claims.tenantId);
    yield* tenant.saveGitHub(claims.userId, {
      grant,
      identity: {
        id: user.id,
        login: user.login,
        noreplyEmail: user.noreplyEmail,
        ...(user.name ? { name: user.name } : {}),
      },
    });
    yield* resumeIfWaiting(claims.sessionKey);
    const settingsToken = yield* Links.sign(secret, "settings", {
      ...claims,
      exp: (yield* Clock.currentTimeMillis) + Links.SETTINGS_LINK_TTL_MS,
    });
    return yield* settingsPage(
      settingsToken,
      claims,
      tenant,
      html`<p class="ok">GitHub linked as <strong>${user.login}</strong>.</p>`,
    );
  });

  if (url.pathname === "/settings") return yield* settingsRoute;
  if (url.pathname === "/github/callback") return yield* githubCallback;
  const [, id, action] = /^\/integrations\/([A-Za-z0-9_-]+)\/([^/]+)$/.exec(url.pathname) ?? [];
  return id !== undefined && action !== undefined ? yield* integrationRoute(id, action) : problem("Not found.", 404);
});

export const handlePages = (
  request: HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, PageServices> =>
  pages(request).pipe(
    Effect.catchTags({
      BodyTooLarge: () => Effect.succeed(problem("The form is too large.", 413)),
      BodyUnreadable: () => Effect.succeed(problem("The form broke off. Try again.")),
    }),
    Effect.catch((error) =>
      Effect.logError("page failed", error).pipe(Effect.as(problem("Storage is unavailable. Try again.", 503))),
    ),
  );
