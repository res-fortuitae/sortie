/**
 * Fake GitHub: the REST + OAuth endpoints `@sortie/github` calls, and git
 * smart-HTTP over real bare repositories (`git http-backend`). One base URL
 * serves as apiUrl, webUrl and gitUrl.
 *
 * REST
 *   GET  /repos/:o/:r/installation                  (Bearer App JWT)
 *   GET  /repos/:o/:r                               (Bearer installation token)
 *   POST /app/installations/:id/access_tokens       (Bearer App JWT) → ghs_fake_…
 *   GET  /user                                      (Bearer user token ghu_fake_…)
 *   GET  /users/:login                              (e.g. my-app[bot])
 *   GET  /repos/:o/:r/pulls?head=o:branch&state=open
 *   POST /repos/:o/:r/pulls
 *   GET  /repos/:o/:r/pulls/:n
 *   GET|POST /repos/:o/:r/issues/:n/comments        any issue number exists
 *   PATCH /repos/:o/:r/issues/comments/:id
 *   POST /repos/:o/:r/issues/:n/reactions, …/issues/comments/:id/reactions, …/pulls/comments/:id/reactions
 *   GET  /repos/:o/:r/commits/:sha/check-runs
 *   POST /repos/:o/:r/check-runs   PATCH /repos/:o/:r/check-runs/:id
 * OAuth
 *   GET  /login/oauth/authorize                     302 → redirect_uri?code=…&state=…
 *   POST /login/oauth/access_token                  code | grant_type=refresh_token
 * Git (HTTP Basic, password = an issued token)
 *   GET  /:o/:r.git/info/refs?service=git-upload-pack|git-receive-pack
 *   POST /:o/:r.git/git-upload-pack | git-receive-pack
 * Inspection
 *   GET  /__fake/pulls   GET /__fake/refs/:o/:r   GET /__fake/tokens
 *   GET  /__fake/comments   GET /__fake/check-runs   GET /__fake/reactions
 *   POST /__fake/rate-limit {requests}   answer the next comment/check/reaction calls with 403
 *   POST /__fake/repos {owner,name}   POST /__fake/reset
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { type GitFailed, GitRepos, layerGitRepos } from "./git.ts";
import {
  checkRun,
  githubTime,
  issueComment,
  reaction,
  installation as installationJson,
  privateUser,
  publicUser,
  pullRequest,
  pullRequestSimple,
  repository,
  type PullInfo,
  type UserInfo,
} from "./github-shapes.ts";
import {
  type Asked,
  authorized,
  bearer,
  type Fake,
  type FakeServer,
  isRecord,
  json,
  type JsonRecord,
  type ListenOptions,
  makeApp,
  parseRecord,
  randomHex,
  randomId,
  readParams,
  type Reply,
  route,
  startFake,
} from "./http.ts";

export const DEFAULT_GITHUB_PORT = 4102;

export type IssuedToken =
  | {
      readonly kind: "installation";
      readonly installationId: number;
      readonly owner: string;
      /** Repo names (lower-case) the token may access. */
      readonly repositories: ReadonlyArray<string>;
      readonly permissions: Readonly<Record<string, string>>;
      readonly expiresAt: number;
    }
  | { readonly kind: "user"; readonly login: string; readonly expiresAt: number };

export interface FakePull {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly head: string;
  readonly base: string;
  readonly draft: boolean;
  readonly headSha: string;
  /** Owner of the fork the head is in. */
  readonly fork?: string;
  readonly baseSha: string;
  readonly state: "open" | "closed";
  readonly html_url: string;
  readonly author: string;
  readonly created_at: string;
}

interface InRepo {
  readonly owner: string;
  readonly repo: string;
}

export interface FakeComment extends InRepo {
  readonly id: number;
  readonly issue: number;
  readonly body: string;
  readonly author: { readonly id: number; readonly login: string; readonly type: "User" | "Bot" };
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface FakeReaction extends InRepo {
  readonly id: number;
  /** `issues/12`, `issues/comments/555` or `pulls/comments/556`. */
  readonly subject: string;
  readonly content: string;
}

export interface FakeCheckRun extends InRepo {
  readonly id: number;
  readonly name: string;
  readonly headSha: string;
  readonly externalId: string | null;
  readonly status: string;
  readonly conclusion: string | null;
  readonly title: string | null;
  readonly summary: string | null;
  readonly startedAt: number;
  readonly completedAt: number | null;
}

export interface FakeGitHubState {
  readonly dataDir: string;
  readonly gitRoot: string;
  readonly tokens: Map<string, IssuedToken>;
  /** OAuth authorization codes issued by /login/oauth/authorize. */
  readonly codes: Set<string>;
  /** Live refresh tokens (single use). */
  readonly refreshTokens: Set<string>;
  readonly pulls: ReadonlyArray<FakePull>;
  readonly comments: ReadonlyArray<FakeComment>;
  readonly reactions: ReadonlyArray<FakeReaction>;
  readonly checkRuns: ReadonlyArray<FakeCheckRun>;
  /** Calls still to be answered with a rate limit. */
  readonly rateLimited: number;
  /** `owner/name` (lower case) → repository id. */
  readonly repositoryIds: Map<string, number>;
  readonly installations: Map<string, number>;
  /** Of the next comment, reaction or check run. */
  readonly nextId: number;
  readonly user: { readonly id: number; readonly login: string; readonly name: string; readonly email: string };
  readonly botUserId: number;
}

export interface FakeGitHubOptions {
  /** Directory for state; bare repos live in `<dataDir>/git`. */
  readonly dataDir: string;
  /** Seed `acme/sample` on startup if absent (default true). */
  readonly seed?: boolean;
  /** Lifetime of issued installation tokens (default 1h). */
  readonly installationTokenTtlMs?: number;
}

export interface FakeGitHub extends FakeServer<FakeGitHubState> {
  /** Resolves once seeding finished. */
  readonly ready: Promise<void>;
}

const INSTALLATION_TOKEN_TTL = 60 * 60 * 1000;
const USER_TOKEN_TTL_S = 8 * 60 * 60;
const REFRESH_TOKEN_TTL_S = 15897600;

/** Installation tokens are ~520 chars like the real ones now. */
const longToken = (prefix: string) => Effect.map(randomHex(256), (hex) => `${prefix}${hex}`.slice(0, 520));

const DOCS = "https://docs.github.com/rest";
const notFound = () => json({ message: "Not Found", documentation_url: DOCS, status: "404" }, 404);
const unauthorized = (message = "Bad credentials") => json({ message, documentation_url: DOCS, status: "401" }, 401);
const forbidden = (message = "Resource not accessible by integration") =>
  json({ message, documentation_url: DOCS, status: "403" }, 403);
/** `validation-error` (422): `message` and `documentation_url` are required. */
const validationFailed = (errors: ReadonlyArray<Record<string, string>>) =>
  json({ message: "Validation Failed", errors, documentation_url: `${DOCS}/pulls/pulls#create-a-pull-request`, status: "422" }, 422);
/** OAuth errors as documented (HTTP 200 with `error`, `error_description`, `error_uri`). */
const oauthError = (error: string, error_description: string, anchor: string) =>
  json({
    error,
    error_description,
    error_uri: `https://docs.github.com/apps/managing-oauth-apps/troubleshooting-oauth-app-access-token-request-errors/#${anchor}`,
  });

const JwtClaims = Schema.fromJsonString(Schema.Struct({ iss: Schema.Union([Schema.String, Schema.Finite]) }));

/** `iss` of an App JWT (the app id), without verifying it. */
const jwtIssuer = (token: string | undefined): number | undefined =>
  Option.fromNullishOr(token?.split(".")[1]).pipe(
    Option.flatMap((payload) => Option.liftThrowable(atob)(payload.replace(/-/g, "+").replace(/_/g, "/"))),
    Option.flatMap(Schema.decodeUnknownOption(JwtClaims)),
    Option.map(({ iss }) => Number(iss)),
    Option.filter(Number.isInteger),
    Option.getOrUndefined,
  );

const looksLikeJwt = (token: string | undefined): boolean => !!token && token.split(".").length === 3;

const basicAuth = (header: string | undefined): Option.Option<{ readonly user: string; readonly password: string }> =>
  Option.fromNullishOr(/^Basic\s+(.+)$/i.exec(header ?? "")?.[1]).pipe(
    Option.flatMap(Option.liftThrowable(atob)),
    Option.filter((decoded) => decoded.includes(":")),
    Option.map((decoded) => {
      const colon = decoded.indexOf(":");
      return { user: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
    }),
  );

const text = (value: unknown) => (typeof value === "string" ? value : "");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const keyOf = (owner: string, repo: string) => `${owner}/${repo}`.toLowerCase();
const badJson = json({ message: "Problems parsing JSON", documentation_url: DOCS, status: "400" }, 400);

/** An answer, and the state after it. */
type Step = readonly [Reply, FakeGitHubState];

const USER = { id: 1001, login: "octo-fake", name: "Octo Fake", email: "octo-fake@example.com" };

const initial = (dataDir: string, gitRoot: string): FakeGitHubState => ({
  dataDir,
  gitRoot,
  tokens: new Map(),
  codes: new Set(),
  refreshTokens: new Set(),
  pulls: [],
  comments: [],
  reactions: [],
  checkRuns: [],
  rateLimited: 0,
  repositoryIds: new Map(),
  installations: new Map(),
  nextId: 9000,
  user: USER,
  botUserId: 41898282,
});

const canAccessRepo = (issued: IssuedToken, owner: string, repo: string): boolean =>
  issued.kind === "user" || (issued.owner === owner.toLowerCase() && issued.repositories.includes(repo.toLowerCase()));

/** Every owner and repository asked about has an id. */
const known = (state: FakeGitHubState, owner: string, repo: string): FakeGitHubState => {
  const installations = state.installations.has(owner.toLowerCase())
    ? state.installations
    : new Map(state.installations).set(owner.toLowerCase(), 50001 + state.installations.size);
  const repositoryIds = state.repositoryIds.has(keyOf(owner, repo))
    ? state.repositoryIds
    : new Map(state.repositoryIds).set(keyOf(owner, repo), 100001 + state.repositoryIds.size);
  return { ...state, installations, repositoryIds };
};

const installationId = (state: FakeGitHubState, owner: string) => state.installations.get(owner.toLowerCase()) ?? 0;
const repositoryId = (state: FakeGitHubState, owner: string, repo: string) => state.repositoryIds.get(keyOf(owner, repo)) ?? 0;
const ownerAccount = (state: FakeGitHubState, owner: string): UserInfo => ({
  id: 3000 + installationId(state, owner),
  login: owner,
  type: "Organization",
});
const userInfo = (state: FakeGitHubState): UserInfo => ({ ...state.user, type: "User" });

const pullInfo = (state: FakeGitHubState, pr: FakePull): PullInfo => ({
  id: pr.number + 900000,
  number: pr.number,
  state: pr.state,
  title: pr.title,
  body: pr.body,
  draft: pr.draft,
  createdAt: pr.created_at,
  author:
    pr.author === state.user.login ? userInfo(state) : { id: state.botUserId, login: pr.author, type: "Bot", name: null },
  owner: ownerAccount(state, pr.owner),
  repo: pr.repo,
  repoId: repositoryId(state, pr.owner, pr.repo),
  head: {
    ref: pr.head,
    sha: pr.headSha,
    ...(pr.fork === undefined
      ? {}
      : { repo: { owner: ownerAccount(state, pr.fork), name: pr.repo, id: repositoryId(state, pr.fork, pr.repo) } }),
  },
  base: { ref: pr.base, sha: pr.baseSha },
});

/** One authenticated request about a repository. */
interface InRepoRequest {
  readonly owner: string;
  readonly repo: string;
  readonly issued: IssuedToken;
  readonly body: JsonRecord;
  readonly now: number;
  readonly baseUrl: string;
  readonly url: URL;
  readonly params: Asked["params"];
}

const inRepo = (item: InRepo, { owner, repo }: InRepoRequest) => item.owner === owner && item.repo === repo;
const infoOf = (state: FakeGitHubState, { owner, repo }: InRepoRequest) => ({
  owner: ownerAccount(state, owner),
  name: repo,
  id: repositoryId(state, owner, repo),
});
const authorOf = (state: FakeGitHubState, { issued }: InRepoRequest) =>
  issued.kind === "user"
    ? { id: state.user.id, login: state.user.login, type: "User" as const }
    : { id: state.botUserId, login: "fake-app[bot]", type: "Bot" as const };
const may = ({ issued }: InRepoRequest, ...permissions: ReadonlyArray<string>) =>
  issued.kind === "user" || permissions.some((name) => issued.permissions[name] === "write");

const commentJson = (state: FakeGitHubState, request: InRepoRequest, c: FakeComment) =>
  issueComment(request.baseUrl, request.baseUrl, {
    ...infoOf(state, request),
    commentId: c.id,
    issueNumber: c.issue,
    body: c.body,
    author: c.author,
    createdAt: githubTime(c.createdAt),
    updatedAt: githubTime(c.updatedAt),
  });

const checkJson = (state: FakeGitHubState, request: InRepoRequest, c: FakeCheckRun) =>
  checkRun(request.baseUrl, request.baseUrl, {
    ...infoOf(state, request),
    checkRunId: c.id,
    checkName: c.name,
    headSha: c.headSha,
    externalId: c.externalId,
    status: c.status,
    conclusion: c.conclusion,
    startedAt: githubTime(c.startedAt),
    completedAt: c.completedAt === null ? null : githubTime(c.completedAt),
    title: c.title,
    summary: c.summary,
  });

const changedCheck = (c: FakeCheckRun, { body, now }: InRepoRequest): FakeCheckRun => {
  const output = isRecord(body["output"]) ? body["output"] : {};
  return {
    ...c,
    status: text(body["status"]) || c.status,
    ...(typeof body["conclusion"] === "string" ? { status: "completed", conclusion: body["conclusion"], completedAt: now } : {}),
    ...(typeof output["title"] === "string" ? { title: output["title"] } : {}),
    ...(typeof output["summary"] === "string" ? { summary: output["summary"] } : {}),
  };
};

const react =
  (subjectOf: (id: string) => string) =>
  (state: FakeGitHubState, request: InRepoRequest): Step => {
    const subject = subjectOf(request.params["id"] ?? "");
    if (!may(request, subject.startsWith("pulls/") ? "pull_requests" : "issues", "pull_requests")) return [forbidden(), state];
    const content = text(request.body["content"]);
    const existing = state.reactions.find((r) => inRepo(r, request) && r.subject === subject && r.content === content);
    const made = existing ?? { owner: request.owner, repo: request.repo, id: state.nextId, subject, content };
    const shape = reaction(request.baseUrl, request.baseUrl, {
      id: made.id,
      user: authorOf(state, request),
      content,
      createdAt: githubTime(request.now),
    });
    return existing
      ? [json(shape, 200), state]
      : [json(shape, 201), { ...state, nextId: state.nextId + 1, reactions: [...state.reactions, made] }];
  };

const listComments = (state: FakeGitHubState, request: InRepoRequest): Step => {
  const query = request.url.searchParams;
  const since = Date.parse(query.get("since") ?? "");
  const perPage = Number(query.get("per_page") ?? 30);
  const page = Number(query.get("page") ?? 1);
  const all = state.comments.filter(
    (c) => inRepo(c, request) && c.issue === Number(request.params["id"]) && (Number.isNaN(since) || c.updatedAt >= since),
  );
  return [json(all.slice((page - 1) * perPage, page * perPage).map((c) => commentJson(state, request, c))), state];
};

const createComment = (state: FakeGitHubState, request: InRepoRequest): Step => {
  if (!may(request, "issues", "pull_requests")) return [forbidden(), state];
  const body = text(request.body["body"]);
  if (body === "" || body.length > 65536) return [validationFailed([{ resource: "IssueComment", field: "body", code: "invalid" }]), state];
  const { owner, repo, now } = request;
  const issue = Number(request.params["id"]);
  const comment = { owner, repo, id: state.nextId, issue, body, author: authorOf(state, request), createdAt: now, updatedAt: now };
  const shape = commentJson(state, request, comment);
  return [
    json(shape, 201, { location: shape.url }),
    { ...state, nextId: state.nextId + 1, comments: [...state.comments, comment] },
  ];
};

const updateComment = (state: FakeGitHubState, request: InRepoRequest): Step => {
  if (!may(request, "issues", "pull_requests")) return [forbidden(), state];
  const found = state.comments.find((c) => inRepo(c, request) && c.id === Number(request.params["id"]));
  if (!found) return [notFound(), state];
  const changed = { ...found, body: text(request.body["body"]), updatedAt: request.now };
  return [
    json(commentJson(state, request, changed)),
    { ...state, comments: state.comments.map((c) => (c === found ? changed : c)) },
  ];
};

const listChecks = (state: FakeGitHubState, request: InRepoRequest): Step => {
  const name = request.url.searchParams.get("check_name");
  const runs = state.checkRuns.filter(
    (c) => inRepo(c, request) && c.headSha === request.params["id"] && (!name || c.name === name),
  );
  return [json({ total_count: runs.length, check_runs: runs.map((c) => checkJson(state, request, c)) }), state];
};

const createCheck = (state: FakeGitHubState, request: InRepoRequest): Step => {
  const { owner, repo, body, issued, now } = request;
  // "Write permission for the REST API to interact with checks is only available to GitHub Apps."
  if (issued.kind === "user" || !may(request, "checks")) return [forbidden(), state];
  const name = text(body["name"]);
  const headSha = text(body["head_sha"]);
  if (!name || !headSha) {
    return [validationFailed([{ resource: "CheckRun", field: name ? "head_sha" : "name", code: "missing_field" }]), state];
  }
  const created = changedCheck(
    {
      owner,
      repo,
      id: state.nextId,
      name,
      headSha,
      externalId: text(body["external_id"]) || null,
      status: "queued",
      conclusion: null,
      title: null,
      summary: null,
      startedAt: now,
      completedAt: null,
    },
    request,
  );
  return [
    json(checkJson(state, request, created), 201),
    { ...state, nextId: state.nextId + 1, checkRuns: [...state.checkRuns, created] },
  ];
};

const updateCheck = (state: FakeGitHubState, request: InRepoRequest): Step => {
  if (request.issued.kind === "user" || !may(request, "checks")) return [forbidden(), state];
  const found = state.checkRuns.find((c) => inRepo(c, request) && c.id === Number(request.params["id"]));
  if (!found) return [notFound(), state];
  const changed = changedCheck(found, request);
  return [json(checkJson(state, request, changed)), { ...state, checkRuns: state.checkRuns.map((c) => (c === found ? changed : c)) }];
};

const getPull = (state: FakeGitHubState, request: InRepoRequest): Step => {
  const found = state.pulls.find(
    (p) => same(p.owner, request.owner) && same(p.repo, request.repo) && p.number === Number(request.params["id"]),
  );
  return [found ? json(pullRequest(request.baseUrl, request.baseUrl, pullInfo(state, found))) : notFound(), state];
};

const listPulls = (state: FakeGitHubState, request: InRepoRequest): Step => {
  const head = request.url.searchParams.get("head");
  const wanted = request.url.searchParams.get("state") ?? "open";
  const list = state.pulls.filter(
    (p) =>
      same(p.owner, request.owner) &&
      same(p.repo, request.repo) &&
      (wanted === "all" || p.state === wanted) &&
      (!head || `${p.owner}:${p.head}` === head),
  );
  return [json(list.map((p) => pullRequestSimple(request.baseUrl, request.baseUrl, pullInfo(state, p)))), state];
};

const createPull =
  (branches: Readonly<Record<string, string>>) =>
  (state: FakeGitHubState, request: InRepoRequest): Step => {
    const { owner, repo, body, issued, baseUrl } = request;
    const title = text(body["title"]);
    const head = text(body["head"]).replace(/^[^:]+:/, "");
    const base = text(body["base"]);
    if (!title || !head || !base) {
      const field = !title ? "title" : !head ? "head" : "base";
      return [validationFailed([{ resource: "PullRequest", field, code: "missing_field" }]), state];
    }
    const headSha = branches[head];
    const baseSha = branches[base];
    if (!headSha || !baseSha) {
      return [validationFailed([{ resource: "PullRequest", field: headSha ? "base" : "head", code: "invalid" }]), state];
    }
    const current = state.pulls.filter((p) => p.owner === owner && p.repo === repo);
    if (current.some((p) => p.state === "open" && p.head === head)) {
      const message = `A pull request already exists for ${owner}:${head}.`;
      return [validationFailed([{ resource: "PullRequest", code: "custom", message }]), state];
    }
    const number = current.reduce((max, p) => Math.max(max, p.number), 0) + 1;
    const pull: FakePull = {
      owner,
      repo,
      number,
      title,
      body: text(body["body"]),
      head,
      base,
      draft: body["draft"] === true,
      headSha,
      baseSha,
      state: "open",
      html_url: `${baseUrl}/${owner}/${repo}/pull/${number}`,
      author: issued.kind === "user" ? issued.login : "app[bot]",
      created_at: githubTime(request.now),
    };
    return [
      json(pullRequest(baseUrl, baseUrl, pullInfo(state, pull)), 201, { location: `${baseUrl}/repos/${owner}/${repo}/pulls/${number}` }),
      { ...state, pulls: [...state.pulls, pull] },
    ];
  };

/** The next call is answered with a rate limit, when one was arranged. */
const limited = (step: (state: FakeGitHubState, request: InRepoRequest) => Step) =>
  (state: FakeGitHubState, request: InRepoRequest): Step =>
    state.rateLimited > 0
      ? [
          json({ message: "You have exceeded a secondary rate limit.", documentation_url: DOCS }, 403, { "retry-after": "1" }),
          { ...state, rateLimited: state.rateLimited - 1 },
        ]
      : step(state, request);

const GIT_PATH = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack|HEAD|objects\/.*)$/;

/** Issued with each grant; refresh tokens are single use. */
const issueUserTokens = (state: Ref.Ref<FakeGitHubState>) =>
  Effect.gen(function* () {
    const accessToken = yield* randomId("ghu_fake_", 18);
    const refreshToken = yield* randomId("ghr_fake_", 30);
    const expiresAt = (yield* Clock.currentTimeMillis) + USER_TOKEN_TTL_S * 1000;
    yield* Ref.update(state, (current) => ({
      ...current,
      tokens: new Map(current.tokens).set(accessToken, { kind: "user", login: current.user.login, expiresAt }),
      refreshTokens: new Set(current.refreshTokens).add(refreshToken),
    }));
    return json({
      access_token: accessToken,
      expires_in: USER_TOKEN_TTL_S,
      refresh_token: refreshToken,
      refresh_token_expires_in: REFRESH_TOKEN_TTL_S,
      scope: "",
      token_type: "bearer",
    });
  });

const without = (set: ReadonlySet<string>, item: string): Set<string> => new Set([...set].filter((other) => other !== item));

interface PreparedFake extends Fake<FakeGitHubState> {
  /** Seeding, once. */
  readonly prepared: Effect.Effect<void>;
}

const makeFakeGitHub = (options: FakeGitHubOptions): Effect.Effect<PreparedFake, never, GitRepos | Scope.Scope> =>
  Effect.gen(function* () {
    const repos = yield* GitRepos;
    const state = yield* Ref.make(initial(options.dataDir, repos.root));
    const ttl = options.installationTokenTtlMs ?? INSTALLATION_TOKEN_TTL;
    const prepared = yield* Effect.cached(
      options.seed === false ? Effect.void : repos.ensure("acme", "sample").pipe(Effect.asVoid, Effect.orDie),
    );
    const orDie = <A>(effect: Effect.Effect<A, GitFailed>) => Effect.orDie(effect);

    const validToken = (token: string | undefined) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const { tokens } = yield* Ref.get(state);
        const issued = token === undefined ? undefined : tokens.get(token);
        return Option.filter(Option.fromNullishOr(issued), ({ expiresAt }) => expiresAt > now);
      });

    /** Authenticated, in a repository that exists; `denied`: what a token of another repository gets. */
    const within =
      (denied: () => Reply, stepOf: (asked: Asked) => Effect.Effect<(state: FakeGitHubState, request: InRepoRequest) => Step>) =>
      (asked: Asked) =>
        Effect.gen(function* () {
          yield* prepared;
          const { request, params } = asked;
          const { owner = "", repo = "" } = params;
          const issued = yield* validToken(bearer(request));
          if (Option.isNone(issued)) return unauthorized();
          if (!(yield* repos.exists(owner, repo))) return notFound();
          if (!canAccessRepo(issued.value, owner, repo)) return denied();
          const body = request.method === "GET" ? Option.some<JsonRecord>({}) : parseRecord(yield* request.text);
          if (Option.isNone(body)) return badJson;
          const step = yield* stepOf(asked);
          const now = yield* Clock.currentTimeMillis;
          const { baseUrl, url } = asked;
          return yield* Ref.modify(state, (current) =>
            step(known(current, owner, repo), { owner, repo, issued: issued.value, body: body.value, now, baseUrl, url, params }),
          );
        });
    const always = (step: (state: FakeGitHubState, request: InRepoRequest) => Step) => () => Effect.succeed(step);
    const conversation = (step: (state: FakeGitHubState, request: InRepoRequest) => Step) => within(notFound, always(limited(step)));

    /** Authenticated with an App JWT. */
    const asApp =
      (handler: (asked: Asked) => ReturnType<Parameters<typeof route>[2]>): Parameters<typeof route>[2] =>
      (asked) =>
        looksLikeJwt(bearer(asked.request))
          ? Effect.andThen(prepared, handler(asked))
          : Effect.succeed(unauthorized("A JSON web token could not be decoded"));

    const git = ({ request, url }: Asked) =>
      Effect.gen(function* () {
        yield* prepared;
        const [, owner = "", repo = "", rest = ""] = GIT_PATH.exec(url.pathname) ?? [];
        if (rest === "") return notFound();
        const basic = basicAuth(request.headers["authorization"]);
        const issued = yield* validToken(Option.getOrUndefined(basic)?.password);
        if (Option.isNone(basic) || Option.isNone(issued)) {
          return HttpServerResponse.text("Authentication required\n", {
            status: 401,
            headers: { "www-authenticate": 'Basic realm="fake-github"' },
          });
        }
        if (!(yield* repos.exists(owner, repo))) return HttpServerResponse.text("Repository not found.\n", { status: 404 });
        if (!canAccessRepo(issued.value, owner, repo)) return HttpServerResponse.text("Permission denied.\n", { status: 403 });
        const hasBody = request.method !== "GET" && request.method !== "HEAD";
        return yield* orDie(
          repos.serve({
            method: request.method,
            query: url.search.replace(/^\?/, ""),
            headers: request.headers,
            body: hasBody ? new Uint8Array(yield* request.arrayBuffer) : new Uint8Array(),
            pathInfo: `/${owner}/${repo}.git/${rest}`,
            remoteUser: basic.value.user || "x-access-token",
          }),
        );
      });

    const inspect = (pick: (current: FakeGitHubState) => unknown) => () =>
      Effect.map(Ref.get(state), (current) => json(pick(current)));

    const REPO = "/repos/:owner/:repo" as const;
    const app = yield* makeApp(
      [
        // ---- inspection
        route("GET", "/__fake/pulls", inspect(({ pulls }) => pulls)),
        route("GET", "/__fake/comments", inspect(({ comments }) => comments)),
        route("GET", "/__fake/reactions", inspect(({ reactions }) => reactions)),
        route("GET", "/__fake/check-runs", inspect(({ checkRuns }) => checkRuns)),
        route("GET", "/__fake/tokens", inspect(({ tokens }) => [...tokens].map(([token, info]) => ({ token, ...info })))),
        route("GET", "/__fake/refs/:owner/:repo", ({ params: { owner = "", repo = "" } }) =>
          Effect.gen(function* () {
            yield* prepared;
            return (yield* repos.exists(owner, repo)) ? json(yield* orDie(repos.branches(owner, repo))) : notFound();
          }),
        ),
        route("POST", "/__fake/rate-limit", ({ request }) =>
          Effect.gen(function* () {
            const params = yield* readParams(request);
            yield* Ref.update(state, (current) => ({ ...current, rateLimited: Number(params["requests"] ?? 1) }));
            return json({ ok: true });
          }),
        ),
        route("POST", "/__fake/repos", ({ request }) =>
          Effect.gen(function* () {
            yield* prepared;
            const { owner, name } = yield* readParams(request);
            if (!owner || !name) return json({ message: "owner and name required" }, 400);
            const created = yield* orDie(repos.ensure(owner, name));
            return json({ created }, created ? 201 : 200);
          }),
        ),
        route("POST", "/__fake/reset", () =>
          Ref.update(state, ({ repositoryIds, installations, nextId, dataDir, gitRoot }) => ({
            ...initial(dataDir, gitRoot),
            repositoryIds,
            installations,
            nextId,
          })).pipe(Effect.as(json({ ok: true }))),
        ),

        // ---- OAuth (web)
        route("GET", "/login/oauth/authorize", ({ url }) =>
          Effect.gen(function* () {
            const redirectUri = url.searchParams.get("redirect_uri");
            if (!redirectUri) return json({ message: "redirect_uri required" }, 400);
            const code = yield* randomId("fake-gh-code-", 8);
            yield* Ref.update(state, (current) => ({ ...current, codes: new Set(current.codes).add(code) }));
            return authorized(redirectUri, code, url.searchParams.get("state"));
          }),
        ),
        route("POST", "/login/oauth/access_token", ({ request }) =>
          Effect.gen(function* () {
            const params = yield* readParams(request);
            if (!params["client_id"] || !params["client_secret"]) {
              return oauthError(
                "incorrect_client_credentials",
                "The client_id and/or client_secret passed are incorrect.",
                "incorrect-client-credentials",
              );
            }
            if (params["grant_type"] === "refresh_token") {
              const given = params["refresh_token"] ?? "";
              const live = yield* Ref.modify(state, (current) => [
                current.refreshTokens.has(given),
                { ...current, refreshTokens: without(current.refreshTokens, given) },
              ]);
              return live
                ? yield* issueUserTokens(state)
                : oauthError("bad_refresh_token", "The refresh token passed is incorrect or expired.", "bad-refresh-token");
            }
            const given = params["code"] ?? "";
            const live = yield* Ref.modify(state, (current) => [
              current.codes.has(given),
              { ...current, codes: without(current.codes, given) },
            ]);
            return live
              ? yield* issueUserTokens(state)
              : oauthError("bad_verification_code", "The code passed is incorrect or expired.", "bad-verification-code");
          }),
        ),

        // ---- the App and its installations
        route("GET", REPO, within(notFound, ({ params: { owner = "", repo = "" } }) =>
          Effect.map(orDie(repos.defaultBranch(owner, repo)), (branch) => (current, request) => [
            json(repository(request.baseUrl, request.baseUrl, ownerAccount(current, owner), repo,
              repositoryId(current, owner, repo), branch, true)), current,
          ]),
        )),
        route(
          "GET",
          `${REPO}/installation`,
          asApp(({ request, params: { owner = "", repo = "" }, baseUrl }) =>
            Effect.gen(function* () {
              if (!(yield* repos.exists(owner, repo))) return notFound();
              const current = yield* Ref.updateAndGet(state, (before) => known(before, owner, repo));
              return json(
                installationJson(baseUrl, baseUrl, {
                  id: installationId(current, owner),
                  appId: jwtIssuer(bearer(request)) ?? 1,
                  appSlug: "fake-app",
                  account: ownerAccount(current, owner),
                  permissions: { contents: "write", pull_requests: "write", metadata: "read" },
                }),
              );
            }),
          ),
        ),
        route(
          "POST",
          "/app/installations/:id/access_tokens",
          asApp(({ request, params }) =>
            Effect.gen(function* () {
              const id = Number(params["id"]);
              const { installations, repositoryIds } = yield* Ref.get(state);
              const owner = [...installations].find(([, value]) => value === id)?.[0];
              if (!owner) return notFound();
              const raw = yield* request.text;
              const body = raw === "" ? Option.some<JsonRecord>({}) : parseRecord(raw);
              if (Option.isNone(body)) return badJson;
              const { repositories: names, repository_ids: ids, permissions: asked } = body.value;
              const repositories = Array.isArray(names)
                ? names.filter((name): name is string => typeof name === "string").map((name) => name.toLowerCase())
                : [...repositoryIds]
                    .filter(([key, repoId]) => key.startsWith(`${owner}/`) && Array.isArray(ids) && ids.includes(repoId))
                    .map(([key]) => key.slice(owner.length + 1));
              const permissions: Readonly<Record<string, string>> = isRecord(asked)
                ? Object.fromEntries(Object.entries(asked).map(([name, level]) => [name, String(level)]))
                : { contents: "write", pull_requests: "write" };
              const token = yield* longToken("ghs_fake_");
              const expiresAt = (yield* Clock.currentTimeMillis) + ttl;
              yield* Ref.update(state, (current) => ({
                ...current,
                tokens: new Map(current.tokens).set(token, {
                  kind: "installation",
                  installationId: id,
                  owner,
                  repositories,
                  permissions,
                  expiresAt,
                }),
              }));
              return json({ token, expires_at: githubTime(expiresAt), permissions, repository_selection: "selected" }, 201);
            }),
          ),
        ),

        // ---- users
        route("GET", "/user", ({ request, baseUrl }) =>
          Effect.gen(function* () {
            const issued = yield* validToken(bearer(request));
            if (Option.isNone(issued)) return unauthorized();
            return issued.value.kind === "user" ? json(privateUser(baseUrl, baseUrl, userInfo(yield* Ref.get(state)))) : forbidden();
          }),
        ),
        route("GET", "/users/:login", ({ params: { login = "" }, baseUrl }) =>
          Effect.map(Ref.get(state), (current) => {
            if (login.endsWith("[bot]")) {
              return json(publicUser(baseUrl, baseUrl, { id: current.botUserId, login, type: "Bot", name: null }));
            }
            return login === current.user.login ? json(publicUser(baseUrl, baseUrl, userInfo(current))) : notFound();
          }),
        ),

        // ---- pull requests
        route("GET", `${REPO}/pulls`, within(forbidden, always(listPulls))),
        route(
          "POST",
          `${REPO}/pulls`,
          within(forbidden, ({ params: { owner = "", repo = "" } }) => Effect.map(orDie(repos.branches(owner, repo)), createPull)),
        ),
        route("GET", `${REPO}/pulls/:id`, within(notFound, always(getPull))),

        // ---- conversations and checks
        route("POST", `${REPO}/issues/:id/reactions`, conversation(react((id) => `issues/${id}`))),
        route("POST", `${REPO}/issues/comments/:id/reactions`, conversation(react((id) => `issues/comments/${id}`))),
        route("POST", `${REPO}/pulls/comments/:id/reactions`, conversation(react((id) => `pulls/comments/${id}`))),
        route("GET", `${REPO}/issues/:id/comments`, conversation(listComments)),
        route("POST", `${REPO}/issues/:id/comments`, conversation(createComment)),
        route("PATCH", `${REPO}/issues/comments/:id`, conversation(updateComment)),
        route("GET", `${REPO}/commits/:id/check-runs`, conversation(listChecks)),
        route("POST", `${REPO}/check-runs`, conversation(createCheck)),
        route("PATCH", `${REPO}/check-runs/:id`, conversation(updateCheck)),
      ],
      git,
    );
    return { app, state, prepared };
  });

export class GitHubFake extends Context.Service<GitHubFake, Fake<FakeGitHubState>>()("@sortie/fakes/GitHubFake") {}

const gitRootOf = (dataDir: string) => `${dataDir.replace(/\/+$/, "")}/git`;

/** Seeds before the first answer. */
export const layerGitHubFake = (options: FakeGitHubOptions): Layer.Layer<GitHubFake> =>
  Layer.effect(GitHubFake, makeFakeGitHub(options)).pipe(Layer.provide(layerGitRepos(gitRootOf(options.dataDir))));

export const startFakeGitHub = (options: FakeGitHubOptions & ListenOptions): FakeGitHub => {
  const { server, fake } = startFake(
    Effect.gen(function* () {
      const context = yield* Layer.build(layerGitRepos(gitRootOf(options.dataDir)));
      return yield* makeFakeGitHub(options).pipe(Effect.provide(context));
    }),
    options,
    DEFAULT_GITHUB_PORT,
  );
  return {
    url: server.url,
    port: server.port,
    stop: server.stop,
    get state() {
      return server.state;
    },
    ready: Effect.runPromise(fake.prepared),
  };
};

/** Exposed for tests: `git` with an isolated config. */
export { git } from "./git.ts";
