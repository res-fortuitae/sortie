import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type { GitHubSettings } from "./GitHub.ts";
import {
  GitHubApi,
  GitHubApiError,
  type CheckRun,
  type CheckRunInput,
  type GitHubApiErrorKind,
  type GitHubComment,
  type InstalledRepo,
  type ReactionTarget,
} from "./GitHubApi.ts";
import { GITHUB_API_VERSION } from "./GitHubLive.ts";
import { importAppKey, signAppJwt } from "./Jwt.ts";

export const GITHUB_API_TIMEOUT = "10 seconds";
export const COMMENTS_PER_PAGE = 100;

/** What the narrowed tokens can do (`metadata: read` is implied). */
export const GITHUB_API_PERMISSIONS = { issues: "write", pull_requests: "write", checks: "write" } as const;

/** Installation tokens live an hour. */
const TOKEN_TTL = "50 minutes";
/** GitHub: without other guidance, wait at least a minute on a secondary limit. */
const SECONDARY_LIMIT_WAIT_MS = 60_000;

const Token = Schema.Struct({ token: Schema.String });
const User = Schema.Struct({ id: Schema.Int, login: Schema.String });
const Comment = Schema.Struct({
  id: Schema.Int,
  html_url: Schema.String,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  user: Schema.NullOr(User),
});
const Pull = Schema.Struct({
  head: Schema.Struct({
    sha: Schema.String,
    ref: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ id: Schema.Int })),
  }),
});
const Check = Schema.Struct({
  id: Schema.Int,
  status: Schema.String,
  external_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const CheckList = Schema.Struct({ check_runs: Schema.Array(Check) });
const ErrorBody = Schema.Struct({ message: Schema.String });

const toComment = (comment: typeof Comment.Type): GitHubComment => ({
  id: comment.id,
  url: comment.html_url,
  body: comment.body ?? "",
  authorId: comment.user?.id ?? null,
  authorLogin: comment.user?.login ?? null,
});

const toCheck = (check: typeof Check.Type): CheckRun => ({
  id: check.id,
  externalId: check.external_id ?? null,
  completed: check.status === "completed",
});

const number = (value: string | undefined): number | undefined =>
  value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;

/**
 * Milliseconds to wait, when the response is a rate limit (primary: no requests
 * remaining; secondary: `retry-after` or a message saying so); else `undefined`.
 */
export const rateLimitWait = (
  status: number,
  headers: Readonly<Record<string, string | undefined>>,
  message: string,
  now: number,
): number | undefined => {
  if (status !== 403 && status !== 429) return undefined;
  const retryAfter = number(headers["retry-after"]);
  if (retryAfter !== undefined) return retryAfter * 1000;
  const reset = number(headers["x-ratelimit-reset"]);
  if (headers["x-ratelimit-remaining"] === "0" && reset !== undefined) return Math.max(1000, reset * 1000 - now);
  return status === 429 || /rate limit/i.test(message) ? SECONDARY_LIMIT_WAIT_MS : undefined;
};

const kindOf = (status: number): GitHubApiErrorKind => {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 410) return "not_found";
  return status >= 500 ? "server" : "invalid";
};

const reactionPath = (target: ReactionTarget): string => {
  switch (target._tag) {
    case "Issue":
      return `/issues/${target.number}/reactions`;
    case "IssueComment":
      return `/issues/comments/${target.commentId}/reactions`;
    case "ReviewComment":
      return `/pulls/comments/${target.commentId}/reactions`;
  }
};

const checkBody = (input: Pick<CheckRunInput, "conclusion" | "output">) => ({
  ...(input.conclusion === null ? { status: "in_progress" } : { status: "completed", conclusion: input.conclusion }),
  output: input.output,
});

export const layerGitHubApi = (settings: GitHubSettings): Layer.Layer<GitHubApi, never, HttpClient.HttpClient> =>
  Layer.effect(
    GitHubApi,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const base = settings.apiUrl.replace(/\/+$/, "");

      const send = (operation: string, request: HttpClientRequest.HttpClientRequest, bearer: string) =>
        Effect.gen(function* () {
          const response = yield* client.execute(
            request.pipe(
              HttpClientRequest.bearerToken(bearer),
              HttpClientRequest.setHeaders({
                Accept: "application/vnd.github+json",
                "User-Agent": `sortie-github-app/${settings.appSlug}`,
                "X-GitHub-Api-Version": GITHUB_API_VERSION,
              }),
            ),
          );
          return { response, text: yield* response.text };
        }).pipe(
          Effect.mapError((cause) => new GitHubApiError({ operation, kind: "transport", message: cause.message })),
          Effect.timeoutOrElse({
            duration: GITHUB_API_TIMEOUT,
            orElse: () => Effect.fail(new GitHubApiError({ operation, kind: "timeout", message: `no answer in ${GITHUB_API_TIMEOUT}` })),
          }),
          Effect.flatMap(({ response, text }) =>
            Effect.gen(function* () {
              const { status } = response;
              if (status >= 200 && status < 300) return text;
              const message = Option.match(Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody))(text), {
                onNone: () => text.slice(0, 300),
                onSome: (body) => body.message,
              });
              const wait = rateLimitWait(status, response.headers, message, yield* Clock.currentTimeMillis);
              return yield* new GitHubApiError({
                operation,
                kind: wait === undefined ? kindOf(status) : "rate_limited",
                status,
                message: `GitHub responded ${status}: ${message}`,
                ...(wait === undefined ? {} : { retryAfterMs: wait }),
              });
            }),
          ),
        );

      const decode =
        <T>(operation: string, codec: Schema.ConstraintCodec<T, unknown>) =>
        (text: string) =>
          Schema.decodeUnknownEffect(Schema.fromJsonString(codec))(text).pipe(
            Effect.mapError(
              (cause) => new GitHubApiError({ operation, kind: "unexpected_response", message: cause.message }),
            ),
          );

      const appKey = yield* Effect.cached(importAppKey(settings.privateKey));
      const tokens = yield* Cache.makeWith(
        (key: string) =>
          Effect.gen(function* () {
            const [installationId, repositoryId] = key.split("/").map(Number);
            const now = yield* Clock.currentTimeMillis;
            const jwt = yield* appKey.pipe(
              Effect.flatMap((privateKey) => signAppJwt(privateKey, settings.appId, now)),
              Effect.mapError((cause) => new GitHubApiError({ operation: "appJwt", kind: "invalid", message: cause.message })),
            );
            const request = HttpClientRequest.post(`${base}/app/installations/${installationId}/access_tokens`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ repository_ids: [repositoryId], permissions: GITHUB_API_PERMISSIONS }),
            );
            const text = yield* send("installationToken", request, jwt);
            return (yield* decode("installationToken", Token)(text)).token;
          }),
        { capacity: 100, timeToLive: (exit) => (Exit.isSuccess(exit) ? TOKEN_TTL : 0) },
      );

      const authorized = (operation: string, repo: InstalledRepo, request: HttpClientRequest.HttpClientRequest) => {
        const key = `${repo.installationId}/${repo.repositoryId}`;
        return Cache.get(tokens, key).pipe(
          Effect.flatMap((token) => send(operation, request, token)),
          Effect.tapError((error) => (error.kind === "unauthorized" ? Cache.invalidate(tokens, key) : Effect.void)),
        );
      };

      const url = (repo: InstalledRepo, path: string) =>
        `${base}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}${path}`;
      const call = <T>(
        operation: string,
        codec: Schema.ConstraintCodec<T, unknown>,
        repo: InstalledRepo,
        request: HttpClientRequest.HttpClientRequest,
      ) => authorized(operation, repo, request).pipe(Effect.flatMap(decode(operation, codec)));
      const json = (body: unknown) => HttpClientRequest.bodyJsonUnsafe(body);

      const botLogin = `${settings.appSlug}[bot]`;
      /** The App has one bot account, whatever the repository. */
      const botId = yield* Ref.make(Option.none<number>());

      return GitHubApi.of({
        botUserId: (repo) =>
          Ref.get(botId).pipe(
            Effect.flatMap(
              Option.match({
                onSome: Effect.succeed,
                onNone: () =>
                  call("botUser", User, repo, HttpClientRequest.get(`${base}/users/${encodeURIComponent(botLogin)}`)).pipe(
                    Effect.map((user) => user.id),
                    Effect.tap((id) => Ref.set(botId, Option.some(id))),
                  ),
              }),
            ),
          ),
        createComment: (repo, issueNumber, body) =>
          call("createComment", Comment, repo, HttpClientRequest.post(url(repo, `/issues/${issueNumber}/comments`)).pipe(json({ body }))).pipe(
            Effect.map(toComment),
          ),
        updateComment: (repo, commentId, body) =>
          call("updateComment", Comment, repo, HttpClientRequest.patch(url(repo, `/issues/comments/${commentId}`)).pipe(json({ body }))).pipe(
            Effect.map(toComment),
          ),
        listComments: (repo, issueNumber, options) =>
          call(
            "listComments",
            Schema.Array(Comment),
            repo,
            HttpClientRequest.get(url(repo, `/issues/${issueNumber}/comments`)).pipe(
              HttpClientRequest.setUrlParams({
                per_page: COMMENTS_PER_PAGE,
                page: options.page,
                ...(options.updatedSince === undefined
                  ? {}
                  : { since: new Date(options.updatedSince).toISOString().replace(/\.\d+Z$/, "Z") }),
              }),
            ),
          ).pipe(Effect.map((comments) => comments.map(toComment))),
        react: (repo, target, content) =>
          authorized("react", repo, HttpClientRequest.post(url(repo, reactionPath(target))).pipe(json({ content }))).pipe(Effect.asVoid),
        getPullRequest: (repo, pull) =>
          call("getPullRequest", Pull, repo, HttpClientRequest.get(url(repo, `/pulls/${pull}`))).pipe(
            Effect.map(({ head }) => ({ headSha: head.sha, headRef: head.ref, headRepositoryId: head.repo?.id ?? null })),
          ),
        listCheckRuns: (repo, headSha, name) =>
          call(
            "listCheckRuns",
            CheckList,
            repo,
            HttpClientRequest.get(url(repo, `/commits/${encodeURIComponent(headSha)}/check-runs`)).pipe(
              HttpClientRequest.setUrlParams({ check_name: name, filter: "all", per_page: 100 }),
            ),
          ).pipe(Effect.map(({ check_runs }) => check_runs.map(toCheck))),
        createCheckRun: (repo, input) =>
          call(
            "createCheckRun",
            Check,
            repo,
            HttpClientRequest.post(url(repo, "/check-runs")).pipe(
              json({ name: input.name, head_sha: input.headSha, external_id: input.externalId, ...checkBody(input) }),
            ),
          ).pipe(Effect.map(toCheck)),
        updateCheckRun: (repo, checkRunId, input) =>
          call("updateCheckRun", Check, repo, HttpClientRequest.patch(url(repo, `/check-runs/${checkRunId}`)).pipe(json(checkBody(input)))).pipe(
            Effect.map(toCheck),
          ),
      });
    }),
  );
