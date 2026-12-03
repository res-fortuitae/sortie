import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { GitHubSettings } from "./Config.ts";
import type { GitHubError } from "./Errors.ts";
import { GitHubApi, type CheckRun, type CheckRunInput, type GitHubComment, type InstalledRepo, type ReactionTarget } from "./GitHubApi.ts";
import { GitHubApp, layerGitHubApp, type TokenScope } from "./GitHubApp.ts";
import { authorized, repoPath, trimSlash } from "./Transport.ts";

export const COMMENTS_PER_PAGE = 100;

/** What the narrowed tokens can do (`metadata: read` is implied). */
export const GITHUB_API_PERMISSIONS = { issues: "write", pull_requests: "write", checks: "write" } as const;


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

export const layerGitHubApiOnApp: Layer.Layer<GitHubApi, never, GitHubApp> = Layer.effect(
  GitHubApi,
  Effect.gen(function* () {
    const app = yield* GitHubApp;
    const base = trimSlash(app.settings.apiUrl);

    const scopeOf = (repo: InstalledRepo): TokenScope => ({
      _tag: "Installed",
      installationId: repo.installationId,
      repositoryId: repo.repositoryId,
      permissions: GITHUB_API_PERMISSIONS,
    });

    const withToken = <A>(
      repo: InstalledRepo,
      request: HttpClientRequest.HttpClientRequest,
      use: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<A, GitHubError>,
    ) =>
      app.token(scopeOf(repo)).pipe(
        Effect.flatMap(({ token }) =>
          use(request.pipe(authorized(token))).pipe(
            Effect.tapError((error) => (error.kind === "unauthorized" ? app.rejected(token) : Effect.void)),
          ),
        ),
      );

    const url = (repo: InstalledRepo, path: string) =>
      `${base}${repoPath(repo)}${path}`;
    const call = <T>(
      operation: string,
      codec: Schema.ConstraintCodec<T, unknown>,
      repo: InstalledRepo,
      request: HttpClientRequest.HttpClientRequest,
    ) => withToken(repo, request, (signed) => app.transport.call(operation, codec, signed));
    const json = (body: unknown) => HttpClientRequest.bodyJsonUnsafe(body);

    return GitHubApi.of({
      botUserId: (repo) => app.bot(scopeOf(repo)).pipe(Effect.map(({ id }) => id)),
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
        withToken(repo, HttpClientRequest.post(url(repo, reactionPath(target))).pipe(json({ content })), (signed) =>
          app.transport.send("react", signed),
        ).pipe(Effect.asVoid),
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

export const layerGitHubApi = (settings: GitHubSettings): Layer.Layer<GitHubApi, never, HttpClient.HttpClient> =>
  layerGitHubApiOnApp.pipe(Layer.provide(layerGitHubApp(settings)));
