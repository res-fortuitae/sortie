/**
 * Live `GitHub` implementation over `effect/http/HttpClient`. WebCrypto only,
 * so the same Layer runs in workerd, Bun and Node.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { OAuthGrant } from "@sortie/core";
import { GitHub, GitHubError, type GitHubSettings, type GitHubUser, type PullRequest, type RepoCoordinates } from "./GitHub.ts";
import { importAppKey, signAppJwt } from "./Jwt.ts";

export const GITHUB_API_VERSION = "2026-03-10";
/** Installation tokens are refreshed this long before they expire. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const trimSlash = (url: string) => url.replace(/\/+$/, "");

// ---------------------------------------------------------------------------
// Response schemas (only the fields we read).
// ---------------------------------------------------------------------------

const Installation = Schema.Struct({ id: Schema.Number });
const InstallationToken = Schema.Struct({ token: Schema.String, expires_at: Schema.String });
const User = Schema.Struct({
  id: Schema.Number,
  login: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const PullSchema = Schema.Struct({ number: Schema.Number, html_url: Schema.String });
const Pulls = Schema.Array(PullSchema);
const OAuthResponse = Schema.Struct({
  access_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.optionalKey(Schema.Number),
  refresh_token: Schema.optionalKey(Schema.String),
  refresh_token_expires_in: Schema.optionalKey(Schema.Number),
  scope: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  error_description: Schema.optionalKey(Schema.String),
});

const describeBody = (json: unknown): string => {
  if (json && typeof json === "object" && "message" in json && typeof json.message === "string") {
    return json.message;
  }
  return typeof json === "string" ? json.slice(0, 500) : JSON.stringify(json)?.slice(0, 500) ?? "";
};

export const layerGitHub = (settings: GitHubSettings): Layer.Layer<GitHub, never, HttpClient.HttpClient> =>
  Layer.effect(
    GitHub,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const apiUrl = trimSlash(settings.apiUrl);
      const webUrl = trimSlash(settings.webUrl);
      const gitUrl = trimSlash(settings.gitUrl);
      const userAgent = `sortie-github-app/${settings.appSlug}`;

      // --- low-level request helper -------------------------------------
      const send = <S extends Schema.Constraint>(
        operation: string,
        request: HttpClientRequest.HttpClientRequest,
        schema: S,
        options: { readonly allow404?: boolean } = {},
      ): Effect.Effect<S["Type"] | undefined, GitHubError, S["DecodingServices"]> =>
        Effect.gen(function* () {
          const response: HttpClientResponse.HttpClientResponse = yield* client
            .execute(
              request.pipe(
                HttpClientRequest.setHeaders({
                  "User-Agent": userAgent,
                  "X-GitHub-Api-Version": GITHUB_API_VERSION,
                }),
              ),
            )
            .pipe(
              Effect.mapError(
                (cause) => new GitHubError({ operation, message: `request failed: ${cause.message}` }),
              ),
            );
          const text = yield* response.text.pipe(
            Effect.mapError((cause) => new GitHubError({ operation, status: response.status, message: cause.message })),
          );
          // Not JSON: described as the text it is.
          const json: unknown = text.length === 0 ? null : Option.getOrElse(parseJson(text), () => text);
          if (options.allow404 && response.status === 404) return undefined;
          if (response.status < 200 || response.status >= 300) {
            return yield* new GitHubError({
              operation,
              status: response.status,
              message: `GitHub responded ${response.status}: ${describeBody(json)}`,
            });
          }
          return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
            Effect.mapError(
              (cause) =>
                new GitHubError({
                  operation,
                  status: response.status,
                  message: `unexpected response shape: ${cause.message}`,
                }),
            ),
          );
        });

      const apiRequest = (method: "GET" | "POST", path: string, bearer: string) =>
        HttpClientRequest.make(method)(`${apiUrl}${path}`).pipe(
          HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
          HttpClientRequest.bearerToken(bearer),
        );

      const must = <A>(operation: string, value: A | undefined): Effect.Effect<A, GitHubError> =>
        value === undefined ? Effect.fail(new GitHubError({ operation, message: "empty response" })) : Effect.succeed(value);

      // --- App JWT ----------------------------------------------------------
      let appKey: CryptoKey | undefined;
      const appJwt = Effect.gen(function* () {
        if (appKey === undefined) appKey = yield* importAppKey(settings.privateKey);
        const now = yield* Clock.currentTimeMillis;
        return yield* signAppJwt(appKey, settings.appId, now);
      });

      // --- Installation tokens (cached per repo) ----------------------------
      const tokenCache = new Map<string, { readonly token: string; readonly expiresAt: number }>();

      const installationToken = (repo: RepoCoordinates) =>
        Effect.gen(function* () {
          const cacheKey = `${repo.owner}/${repo.name}`.toLowerCase();
          const now = yield* Clock.currentTimeMillis;
          const cached = tokenCache.get(cacheKey);
          if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > now) return cached;

          const jwt = yield* appJwt;
          const installation = yield* send(
            "installationToken",
            apiRequest("GET", `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/installation`, jwt),
            Installation,
            { allow404: true },
          );
          if (installation === undefined) {
            return yield* new GitHubError({
              operation: "installationToken",
              status: 404,
              message: `GitHub App ${settings.appSlug} is not installed on ${repo.owner}/${repo.name}`,
            });
          }
          const issued = yield* send(
            "installationToken",
            apiRequest("POST", `/app/installations/${installation.id}/access_tokens`, jwt).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                repositories: [repo.name],
                permissions: { contents: "write", pull_requests: "write" },
              }),
            ),
            InstallationToken,
          ).pipe(Effect.flatMap((v) => must("installationToken", v)));
          const expiresAt = Date.parse(issued.expires_at);
          const entry = { token: issued.token, expiresAt: Number.isNaN(expiresAt) ? now + 55 * 60 * 1000 : expiresAt };
          tokenCache.set(cacheKey, entry);
          return entry;
        });

      // --- User-to-server OAuth -------------------------------------------
      const oauthToken = (operation: string, params: Record<string, string>) =>
        Effect.gen(function* () {
          const body = yield* send(
            operation,
            HttpClientRequest.post(`${webUrl}/login/oauth/access_token`).pipe(
              HttpClientRequest.setHeader("Accept", "application/json"),
              HttpClientRequest.bodyUrlParams({
                client_id: settings.clientId,
                client_secret: settings.clientSecret,
                ...params,
              }),
            ),
            OAuthResponse,
          ).pipe(Effect.flatMap((v) => must(operation, v)));
          if (body.error !== undefined || body.access_token === undefined) {
            return yield* new GitHubError({
              operation,
              status: 400,
              message: body.error
                ? `${body.error}${body.error_description ? `: ${body.error_description}` : ""}`
                : "OAuth response did not contain an access_token",
            });
          }
          const now = yield* Clock.currentTimeMillis;
          return {
            accessToken: body.access_token,
            ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
            ...(body.expires_in === undefined ? {} : { expiresAt: now + body.expires_in * 1000 }),
            ...(body.refresh_token_expires_in === undefined
              ? {}
              : { refreshTokenExpiresAt: now + body.refresh_token_expires_in * 1000 }),
            ...(body.scope ? { scope: body.scope } : {}),
          } satisfies OAuthGrant;
        });

      const getAuthenticatedUser = (accessToken: string) =>
        send("getAuthenticatedUser", apiRequest("GET", "/user", accessToken), User).pipe(
          Effect.flatMap((v) => must("getAuthenticatedUser", v)),
          Effect.map((u): GitHubUser => {
            const base = { id: u.id, login: u.login, noreplyEmail: `${u.id}+${u.login}@users.noreply.github.com` };
            return u.name ? { ...base, name: u.name } : base;
          }),
        );

      // --- Bot identity (cached after first success) ------------------------
      let bot: { readonly name: string; readonly email: string } | undefined;
      const botName = `${settings.appSlug}[bot]`;
      const botIdentity = (repo: RepoCoordinates) =>
        Effect.suspend(() =>
        bot !== undefined
          ? Effect.succeed(bot)
          : installationToken(repo).pipe(
              Effect.flatMap(({ token }) =>
                send(
                  "botIdentity",
                  HttpClientRequest.get(`${apiUrl}/users/${encodeURIComponent(botName)}`).pipe(
                    HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
                    HttpClientRequest.bearerToken(token),
                  ),
                  User,
                ),
              ),
            ).pipe(
              Effect.flatMap((v) => must("botIdentity", v)),
              Effect.map((u) => {
                bot = { name: botName, email: `${u.id}+${botName}@users.noreply.github.com` };
                return bot;
              }),
            ),
        );

      // --- Pull requests ------------------------------------------------------
      const repoPath = (o: RepoCoordinates) => `/repos/${encodeURIComponent(o.owner)}/${encodeURIComponent(o.name)}`;

      const findOpenPullRequest = (token: string, options: RepoCoordinates & { readonly head: string }) =>
        send(
          "findOpenPullRequest",
          apiRequest("GET", `${repoPath(options)}/pulls`, token).pipe(
            HttpClientRequest.setUrlParams({ head: `${options.owner}:${options.head}`, state: "open" }),
          ),
          Pulls,
        ).pipe(
          Effect.map((pulls) => {
            const first = pulls?.[0];
            return first ? Option.some<PullRequest>({ number: first.number, url: first.html_url }) : Option.none();
          }),
        );

      const createPullRequest = (
        token: string,
        options: RepoCoordinates & {
          readonly head: string;
          readonly base: string;
          readonly title: string;
          readonly body: string;
          readonly draft: boolean;
        },
      ) =>
        send(
          "createPullRequest",
          apiRequest("POST", `${repoPath(options)}/pulls`, token).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              title: options.title,
              head: options.head,
              base: options.base,
              body: options.body,
              draft: options.draft,
            }),
          ),
          PullSchema,
        ).pipe(
          Effect.flatMap((v) => must("createPullRequest", v)),
          Effect.map((pr): PullRequest => ({ number: pr.number, url: pr.html_url })),
          // A concurrent creator won the race (422 "A pull request already exists"): return theirs.
          Effect.catchIf(
            (error) => error.status === 422,
            (error) =>
              findOpenPullRequest(token, options).pipe(
                Effect.flatMap(Option.match({ onNone: () => Effect.fail(error), onSome: Effect.succeed })),
              ),
          ),
        );

      return GitHub.of({
        installationToken,
        userAuthorizeUrl: ({ redirectUri, state }) => {
          const params = new URLSearchParams({ client_id: settings.clientId, redirect_uri: redirectUri, state });
          return `${webUrl}/login/oauth/authorize?${params.toString()}`;
        },
        exchangeUserCode: ({ code, redirectUri }) =>
          oauthToken("exchangeUserCode", { code, redirect_uri: redirectUri }),
        refreshUserToken: (refreshToken) =>
          oauthToken("refreshUserToken", { grant_type: "refresh_token", refresh_token: refreshToken }),
        getAuthenticatedUser,
        botIdentity,
        findOpenPullRequest,
        createPullRequest,
        gitRemote: (repo) => `${gitUrl}/${repo.owner}/${repo.name}.git`,
      });
    }),
  );
