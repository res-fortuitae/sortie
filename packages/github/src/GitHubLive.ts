/** Live `GitHub` on the App. */
import type { OAuthGrant } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { GitHubError } from "./Errors.ts";
import { GitHub, type GitHubUser, type PullRequest, type RepoCoordinates } from "./GitHub.ts";
import { GitHubApp, type TokenScope } from "./GitHubApp.ts";
import { authorized, repoPath, trimSlash } from "./Transport.ts";

/** What the git proxy's tokens can do (`metadata: read` is implied). */
export const GITHUB_REPO_PERMISSIONS = { contents: "write", pull_requests: "write" } as const;

const User = Schema.Struct({
  id: Schema.Int,
  login: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const Pull = Schema.Struct({ number: Schema.Int, html_url: Schema.String, draft: Schema.optionalKey(Schema.Boolean) });
const OAuthResponse = Schema.Struct({
  access_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.optionalKey(Schema.Finite),
  refresh_token: Schema.optionalKey(Schema.String),
  refresh_token_expires_in: Schema.optionalKey(Schema.Finite),
  scope: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  error_description: Schema.optionalKey(Schema.String),
});

const toPull = (pull: typeof Pull.Type): PullRequest => ({ number: pull.number, url: pull.html_url, ...(pull.draft === undefined ? {} : { draft: pull.draft }) });

const scopeOf = ({ owner, name }: RepoCoordinates): TokenScope => ({
  _tag: "Named",
  owner,
  name,
  permissions: GITHUB_REPO_PERMISSIONS,
});

export const layerGitHubOnApp: Layer.Layer<GitHub, never, GitHubApp> = Layer.effect(
  GitHub,
  Effect.gen(function* () {
    const app = yield* GitHubApp;
    const { settings } = app;
    const apiUrl = trimSlash(settings.apiUrl);
    const webUrl = trimSlash(settings.webUrl);
    const gitUrl = trimSlash(settings.gitUrl);

    /** `token` is a person's or the App's; only the App's can be forgotten. */
    const call = <T>(
      operation: string,
      codec: Schema.ConstraintCodec<T, unknown>,
      token: string,
      request: HttpClientRequest.HttpClientRequest,
    ) =>
      app.transport
        .call(operation, codec, request.pipe(authorized(token)))
        .pipe(Effect.tapError((error) => (error.kind === "unauthorized" ? app.rejected(token) : Effect.void)));

    const oauthToken = (operation: string, params: Record<string, string>) =>
      Effect.gen(function* () {
        const body = yield* app.transport.call(
          operation,
          OAuthResponse,
          HttpClientRequest.post(`${webUrl}/login/oauth/access_token`).pipe(
            HttpClientRequest.setHeader("Accept", "application/json"),
            HttpClientRequest.bodyUrlParams({
              client_id: settings.clientId,
              client_secret: Redacted.value(settings.clientSecret),
              ...params,
            }),
          ),
        );
        if (body.error !== undefined || body.access_token === undefined) {
          const description = body.error_description ? `: ${body.error_description}` : "";
          return yield* new GitHubError({
            operation,
            kind: "invalid",
            status: 400,
            message: body.error ? `${body.error}${description}` : "OAuth response did not contain an access_token",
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

    const findOpenPullRequest: GitHub["Service"]["findOpenPullRequest"] = (token, options) =>
      call(
        "findOpenPullRequest",
        Schema.Array(Pull),
        token,
        HttpClientRequest.get(`${apiUrl}${repoPath(options)}/pulls`).pipe(
          HttpClientRequest.setUrlParams({ head: `${options.owner}:${options.head}`, state: "open" }),
        ),
      ).pipe(Effect.map(([first]) => Option.map(Option.fromUndefinedOr(first), toPull)));

    return GitHub.of({
      installationToken: (repo) => app.token(scopeOf(repo)),
      defaultBranch: (repo) =>
        app.token(scopeOf(repo)).pipe(
          Effect.flatMap(({ token }) =>
            call("defaultBranch", Schema.Struct({ default_branch: Schema.NonEmptyString }), token,
              HttpClientRequest.get(`${apiUrl}${repoPath(repo)}`)),
          ),
          Effect.map(({ default_branch }) => default_branch),
        ),
      userAuthorizeUrl: ({ redirectUri, state }) => {
        const params = new URLSearchParams({ client_id: settings.clientId, redirect_uri: redirectUri, state });
        return `${webUrl}/login/oauth/authorize?${params.toString()}`;
      },
      exchangeUserCode: ({ code, redirectUri }) => oauthToken("exchangeUserCode", { code, redirect_uri: redirectUri }),
      refreshUserToken: (refreshToken) =>
        oauthToken("refreshUserToken", { grant_type: "refresh_token", refresh_token: refreshToken }),
      getAuthenticatedUser: (accessToken) =>
        call("getAuthenticatedUser", User, accessToken, HttpClientRequest.get(`${apiUrl}/user`)).pipe(
          Effect.map(
            (user): GitHubUser => ({
              id: user.id,
              login: user.login,
              noreplyEmail: `${user.id}+${user.login}@users.noreply.github.com`,
              ...(user.name ? { name: user.name } : {}),
            }),
          ),
        ),
      botIdentity: (repo) =>
        app.bot(scopeOf(repo)).pipe(
          Effect.map(({ id }) => {
            const name = `${settings.appSlug}[bot]`;
            return { name, email: `${id}+${name}@users.noreply.github.com` };
          }),
        ),
      findOpenPullRequest,
      createPullRequest: (token, options) =>
        call(
          "createPullRequest",
          Pull,
          token,
          HttpClientRequest.post(`${apiUrl}${repoPath(options)}/pulls`).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              title: options.title,
              head: options.head,
              base: options.base,
              body: options.body,
              draft: options.draft,
            }),
          ),
        ).pipe(
          Effect.map((pull): PullRequest => ({ ...toPull(pull), created: true })),
          // A concurrent creator won the race (422 "A pull request already exists"): return theirs, as existing.
          Effect.catchIf(
            (error) => error.status === 422,
            (error) =>
              findOpenPullRequest(token, options).pipe(
                Effect.flatMap(Option.match({ onNone: () => Effect.fail(error), onSome: Effect.succeed })),
              ),
          ),
        ),
      gitRemote: (repo) => `${gitUrl}/${repo.owner}/${repo.name}.git`,
    });
  }),
);
