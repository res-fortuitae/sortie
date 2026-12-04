/**
 * Fake GitHub: the REST + OAuth endpoints `@sortie/github` calls, and git
 * smart-HTTP over real bare repositories (`git http-backend`). One base URL
 * serves as apiUrl, webUrl and gitUrl.
 *
 * REST
 *   GET  /repos/:o/:r/installation                  (Bearer App JWT)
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
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { bearer, json, randomId, readParams, redirect, serve, type FakeServer, type ListenOptions } from "./http.ts";
import { ensureRepo, git, httpBackend, listBranches, repoExists } from "./git.ts";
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
  type PullInfo,
  type UserInfo,
} from "./github-shapes.ts";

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
  state: "open" | "closed";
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
  body: string;
  readonly author: { readonly id: number; readonly login: string; readonly type: "User" | "Bot" };
  readonly createdAt: number;
  updatedAt: number;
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
  status: string;
  conclusion: string | null;
  title: string | null;
  summary: string | null;
  readonly startedAt: number;
  completedAt: number | null;
}

export interface FakeGitHubState {
  readonly dataDir: string;
  readonly gitRoot: string;
  tokens: Map<string, IssuedToken>;
  /** OAuth authorization codes issued by /login/oauth/authorize. */
  codes: Set<string>;
  /** Live refresh tokens (single use). */
  refreshTokens: Set<string>;
  pulls: FakePull[];
  comments: FakeComment[];
  reactions: FakeReaction[];
  checkRuns: FakeCheckRun[];
  /** Calls still to be answered with a rate limit. */
  rateLimited: number;
  /** `owner/name` (lower case) → repository id. */
  repositoryIds: Map<string, number>;
  installations: Map<string, number>;
  readonly user: { readonly id: number; readonly login: string; readonly name: string; readonly email: string };
  readonly botUserId: number;
}

export interface FakeGitHubOptions extends ListenOptions {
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
const longToken = (prefix: string) => `${prefix}${randomId("", 256)}`.slice(0, 520);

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

/** `iss` of an App JWT (the app id), without verifying it. */
const jwtIssuer = (token: string | undefined): number | undefined => {
  try {
    const payload = JSON.parse(atob((token ?? "").split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { iss?: unknown };
    const iss = Number(payload.iss);
    return Number.isInteger(iss) ? iss : undefined;
  } catch {
    return undefined;
  }
};

const looksLikeJwt = (token: string | undefined): boolean => !!token && token.split(".").length === 3;

const decodeBasic = (request: Request): { user: string; password: string } | undefined => {
  const header = request.headers.get("authorization");
  const match = header ? /^Basic\s+(.+)$/i.exec(header) : null;
  if (!match?.[1]) return undefined;
  try {
    const decoded = atob(match[1]);
    const colon = decoded.indexOf(":");
    return colon === -1 ? undefined : { user: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
  } catch {
    return undefined;
  }
};

export const startFakeGitHub = (options: FakeGitHubOptions): FakeGitHub => {
  const gitRoot = join(options.dataDir, "git");
  mkdirSync(gitRoot, { recursive: true });
  const state: FakeGitHubState = {
    dataDir: options.dataDir,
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
    user: { id: 1001, login: "octo-fake", name: "Octo Fake", email: "octo-fake@example.com" },
    botUserId: 41898282,
  };
  const ttl = options.installationTokenTtlMs ?? INSTALLATION_TOKEN_TTL;
  const ready = options.seed === false ? Promise.resolve() : ensureRepo(gitRoot, "acme", "sample").then(() => undefined);

  const ownerAccount = (owner: string): UserInfo => ({
    id: 3000 + installationId(owner),
    login: owner,
    type: "Organization",
  });
  const userInfo = (): UserInfo => ({ ...state.user, type: "User" });

  const installationId = (owner: string) => {
    const key = owner.toLowerCase();
    let id = state.installations.get(key);
    if (id === undefined) {
      id = 50000 + state.installations.size + 1;
      state.installations.set(key, id);
    }
    return id;
  };

  const repositoryId = (owner: string, repo: string) => {
    const key = `${owner}/${repo}`.toLowerCase();
    let id = state.repositoryIds.get(key);
    if (id === undefined) {
      id = 100001 + state.repositoryIds.size;
      state.repositoryIds.set(key, id);
    }
    return id;
  };

  const validToken = (token: string | undefined): IssuedToken | undefined => {
    if (!token) return undefined;
    const issued = state.tokens.get(token);
    return issued && issued.expiresAt > Date.now() ? issued : undefined;
  };

  const canAccessRepo = (issued: IssuedToken | undefined, owner: string, repo: string): boolean => {
    if (!issued) return false;
    if (issued.kind === "user") return true;
    return issued.owner === owner.toLowerCase() && issued.repositories.includes(repo.toLowerCase());
  };

  const issueUserTokens = () => {
    const accessToken = randomId("ghu_fake_", 18);
    const refreshToken = randomId("ghr_fake_", 30);
    state.tokens.set(accessToken, { kind: "user", login: state.user.login, expiresAt: Date.now() + USER_TOKEN_TTL_S * 1000 });
    state.refreshTokens.add(refreshToken);
    return json({
      access_token: accessToken,
      expires_in: USER_TOKEN_TTL_S,
      refresh_token: refreshToken,
      refresh_token_expires_in: REFRESH_TOKEN_TTL_S,
      scope: "",
      token_type: "bearer",
    });
  };

  const pullInfo = (pr: FakePull): PullInfo => ({
    id: pr.number + 900000,
    number: pr.number,
    state: pr.state,
    title: pr.title,
    body: pr.body,
    draft: pr.draft,
    createdAt: pr.created_at,
    author:
      pr.author === state.user.login ? userInfo() : { id: state.botUserId, login: pr.author, type: "Bot", name: null },
    owner: ownerAccount(pr.owner),
    repo: pr.repo,
    repoId: repositoryId(pr.owner, pr.repo),
    head: {
      ref: pr.head,
      sha: pr.headSha,
      ...(pr.fork === undefined ? {} : { repo: { owner: ownerAccount(pr.fork), name: pr.repo, id: repositoryId(pr.fork, pr.repo) } }),
    },
    base: { ref: pr.base, sha: pr.baseSha },
  });

  const handlePulls = async (request: Request, url: URL, owner: string, repo: string, baseUrl: string) => {
    const issued = validToken(bearer(request));
    if (!issued) return unauthorized();
    if (!repoExists(gitRoot, owner, repo)) return notFound();
    if (!canAccessRepo(issued, owner, repo)) {
      return forbidden();
    }
    const forRepo = state.pulls.filter(
      (p) => p.owner.toLowerCase() === owner.toLowerCase() && p.repo.toLowerCase() === repo.toLowerCase(),
    );
    if (request.method === "GET") {
      const head = url.searchParams.get("head");
      const wanted = url.searchParams.get("state") ?? "open";
      const list = forRepo.filter(
        (p) => (wanted === "all" || p.state === wanted) && (!head || `${p.owner}:${p.head}` === head),
      );
      return json(list.map((p) => pullRequestSimple(baseUrl, baseUrl, pullInfo(p))));
    }
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ message: "Problems parsing JSON", documentation_url: DOCS, status: "400" }, 400);
    }
    const title = typeof body["title"] === "string" ? body["title"] : "";
    const head = typeof body["head"] === "string" ? body["head"].replace(/^[^:]+:/, "") : "";
    const base = typeof body["base"] === "string" ? body["base"] : "";
    if (!title || !head || !base) {
      return validationFailed([{ resource: "PullRequest", field: !title ? "title" : !head ? "head" : "base", code: "missing_field" }]);
    }
    const branches = await listBranches(gitRoot, owner, repo);
    const headSha = branches[head];
    const baseSha = branches[base];
    if (!headSha || !baseSha) {
      return validationFailed([{ resource: "PullRequest", field: headSha ? "base" : "head", code: "invalid" }]);
    }
    // Re-read after the last await: everything below runs synchronously, so the
    // duplicate check and number assignment are atomic w.r.t. concurrent creates.
    const current = state.pulls.filter((p) => p.owner === owner && p.repo === repo);
    if (current.some((p) => p.state === "open" && p.head === head)) {
      return validationFailed([
        { resource: "PullRequest", code: "custom", message: `A pull request already exists for ${owner}:${head}.` },
      ]);
    }
    const number = current.reduce((max, p) => Math.max(max, p.number), 0) + 1;
    const pr: FakePull = {
      owner,
      repo,
      number,
      title,
      body: typeof body["body"] === "string" ? body["body"] : "",
      head,
      base,
      draft: body["draft"] === true,
      headSha,
      baseSha,
      state: "open",
      html_url: `${baseUrl}/${owner}/${repo}/pull/${number}`,
      author: issued.kind === "user" ? issued.login : "app[bot]",
      created_at: githubTime(Date.now()),
    };
    state.pulls.push(pr);
    console.log(`[fake-github] PR #${number} ${owner}/${repo} ${head} → ${base}: ${title}`);
    return json(pullRequest(baseUrl, baseUrl, pullInfo(pr)), 201, {
      location: `${baseUrl}/repos/${owner}/${repo}/pulls/${number}`,
    });
  };

  let nextId = 9000;

  const handleConversation = async (request: Request, url: URL, owner: string, repo: string, rest: string, baseUrl: string): Promise<Response> => {
    const { method } = request;
    const issued = validToken(bearer(request));
    if (!issued) return unauthorized();
    if (!repoExists(gitRoot, owner, repo) || !canAccessRepo(issued, owner, repo)) return notFound();
    const pull = /^pulls\/(\d+)$/.exec(rest);
    if (method === "GET" && pull) {
      const found = state.pulls.find(
        (p) => p.owner.toLowerCase() === owner.toLowerCase() && p.repo.toLowerCase() === repo.toLowerCase() && p.number === Number(pull[1]),
      );
      return found ? json(pullRequest(baseUrl, baseUrl, pullInfo(found))) : notFound();
    }
    if (state.rateLimited > 0) {
      state.rateLimited--;
      return json({ message: "You have exceeded a secondary rate limit.", documentation_url: DOCS }, 403, { "retry-after": "1" });
    }
    const may = (...permissions: ReadonlyArray<string>) =>
      issued.kind === "user" || permissions.some((name) => issued.permissions[name] === "write");
    const now = Date.now();
    const author =
      issued.kind === "user"
        ? { id: state.user.id, login: state.user.login, type: "User" as const }
        : { id: state.botUserId, login: "fake-app[bot]", type: "Bot" as const };
    const info = { owner: ownerAccount(owner), name: repo, id: repositoryId(owner, repo) };
    const inRepo = (item: InRepo) => item.owner === owner && item.repo === repo;
    const body: Record<string, unknown> = method === "GET" ? {} : ((await request.json().catch(() => ({}))) as Record<string, unknown>);
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    const commentJson = (c: FakeComment) =>
      issueComment(baseUrl, baseUrl, {
        ...info,
        commentId: c.id,
        issueNumber: c.issue,
        body: c.body,
        author: c.author,
        createdAt: githubTime(c.createdAt),
        updatedAt: githubTime(c.updatedAt),
      });
    let m: RegExpExecArray | null;

    if ((m = /^(issues\/\d+|issues\/comments\/\d+|pulls\/comments\/\d+)\/reactions$/.exec(rest)) && method === "POST") {
      const subject = m[1] ?? "";
      if (!may(subject.startsWith("pulls/") ? "pull_requests" : "issues", "pull_requests")) return forbidden();
      const existing = state.reactions.find((r) => inRepo(r) && r.subject === subject && r.content === body["content"]);
      const made = existing ?? { owner, repo, id: nextId++, subject, content: text(body["content"]) };
      if (!existing) state.reactions.push(made);
      return json(reaction(baseUrl, baseUrl, { id: made.id, user: author, content: made.content, createdAt: githubTime(now) }), existing ? 200 : 201);
    }
    if ((m = /^issues\/(\d+)\/comments$/.exec(rest))) {
      const issue = Number(m[1]);
      if (method === "GET") {
        const since = Date.parse(url.searchParams.get("since") ?? "");
        const perPage = Number(url.searchParams.get("per_page") ?? 30);
        const page = Number(url.searchParams.get("page") ?? 1);
        const all = state.comments.filter((c) => inRepo(c) && c.issue === issue && (Number.isNaN(since) || c.updatedAt >= since));
        return json(all.slice((page - 1) * perPage, page * perPage).map(commentJson));
      }
      if (method === "POST") {
        if (!may("issues", "pull_requests")) return forbidden();
        if (text(body["body"]) === "" || text(body["body"]).length > 65536) {
          return validationFailed([{ resource: "IssueComment", field: "body", code: "invalid" }]);
        }
        const comment: FakeComment = { owner, repo, id: nextId++, issue, body: text(body["body"]), author, createdAt: now, updatedAt: now };
        state.comments.push(comment);
        console.log(`[fake-github] comment ${owner}/${repo}#${issue}: ${comment.body.slice(0, 200)}`);
        const shape = commentJson(comment);
        return json(shape, 201, { location: shape.url });
      }
    }
    if ((m = /^issues\/comments\/(\d+)$/.exec(rest)) && method === "PATCH") {
      if (!may("issues", "pull_requests")) return forbidden();
      const comment = state.comments.find((c) => inRepo(c) && c.id === Number(m?.[1]));
      if (!comment) return notFound();
      comment.body = text(body["body"]);
      comment.updatedAt = now;
      return json(commentJson(comment));
    }
    const checkJson = (c: FakeCheckRun) =>
      checkRun(baseUrl, baseUrl, {
        ...info,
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
    const applyCheck = (c: FakeCheckRun) => {
      const output = (body["output"] ?? {}) as Record<string, unknown>;
      c.status = text(body["status"]) || c.status;
      if (typeof body["conclusion"] === "string") {
        c.status = "completed";
        c.conclusion = body["conclusion"];
        c.completedAt = now;
      }
      if (typeof output["title"] === "string") c.title = output["title"];
      if (typeof output["summary"] === "string") c.summary = output["summary"];
      return c;
    };
    if ((m = /^commits\/([^/]+)\/check-runs$/.exec(rest)) && method === "GET") {
      const name = url.searchParams.get("check_name");
      const runs = state.checkRuns.filter((c) => inRepo(c) && c.headSha === m?.[1] && (!name || c.name === name));
      return json({ total_count: runs.length, check_runs: runs.map(checkJson) });
    }
    if (rest === "check-runs" && method === "POST") {
      // "Write permission for the REST API to interact with checks is only available to GitHub Apps."
      if (issued.kind === "user" || !may("checks")) return forbidden();
      if (!text(body["name"]) || !text(body["head_sha"])) {
        return validationFailed([{ resource: "CheckRun", field: text(body["name"]) ? "head_sha" : "name", code: "missing_field" }]);
      }
      const created = applyCheck({
        owner,
        repo,
        id: nextId++,
        name: text(body["name"]),
        headSha: text(body["head_sha"]),
        externalId: text(body["external_id"]) || null,
        status: "queued",
        conclusion: null,
        title: null,
        summary: null,
        startedAt: now,
        completedAt: null,
      });
      state.checkRuns.push(created);
      return json(checkJson(created), 201);
    }
    if ((m = /^check-runs\/(\d+)$/.exec(rest)) && method === "PATCH") {
      if (issued.kind === "user" || !may("checks")) return forbidden();
      const found = state.checkRuns.find((c) => inRepo(c) && c.id === Number(m?.[1]));
      return found ? json(checkJson(applyCheck(found))) : notFound();
    }
    return notFound();
  };

  const handleGit = async (request: Request, url: URL) => {
    const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack|HEAD|objects\/.*)$/.exec(
      url.pathname,
    );
    if (!match) return undefined;
    const [, owner = "", repo = "", rest = ""] = match;
    const basic = decodeBasic(request);
    const issued = validToken(basic?.password);
    if (!basic || !issued) {
      return new Response("Authentication required\n", {
        status: 401,
        headers: { "www-authenticate": 'Basic realm="fake-github"', "content-type": "text/plain" },
      });
    }
    if (!repoExists(gitRoot, owner, repo)) return new Response("Repository not found.\n", { status: 404 });
    if (!canAccessRepo(issued, owner, repo)) return new Response("Permission denied.\n", { status: 403 });
    return httpBackend(gitRoot, request, `/${owner}/${repo}.git/${rest}`, basic.user || "x-access-token");
  };

  const server = serve(options, DEFAULT_GITHUB_PORT, state, async (request) => {
    await ready;
    const url = new URL(request.url);
    const baseUrl = fake.url;
    const path = url.pathname;
    const method = request.method;
    let m: RegExpExecArray | null;

    // ---- inspection -----------------------------------------------------
    if (method === "GET" && path === "/__fake/pulls") return json(state.pulls);
    if (method === "GET" && path === "/__fake/comments") return json(state.comments);
    if (method === "GET" && path === "/__fake/reactions") return json(state.reactions);
    if (method === "GET" && path === "/__fake/check-runs") return json(state.checkRuns);
    if (method === "POST" && path === "/__fake/rate-limit") {
      state.rateLimited = Number((await readParams(request))["requests"] ?? 1);
      return json({ ok: true });
    }
    if (method === "GET" && path === "/__fake/tokens") {
      return json([...state.tokens].map(([token, info]) => ({ token, ...info })));
    }
    if (method === "GET" && (m = /^\/__fake\/refs\/([^/]+)\/([^/]+)$/.exec(path))) {
      const [, owner = "", repo = ""] = m;
      if (!repoExists(gitRoot, owner, repo)) return notFound();
      return json(await listBranches(gitRoot, owner, repo));
    }
    if (method === "POST" && path === "/__fake/repos") {
      const params = await readParams(request);
      if (!params["owner"] || !params["name"]) return json({ message: "owner and name required" }, 400);
      const created = await ensureRepo(gitRoot, params["owner"], params["name"]);
      return json({ created }, created ? 201 : 200);
    }
    if (method === "POST" && path === "/__fake/reset") {
      state.tokens.clear();
      state.codes.clear();
      state.refreshTokens.clear();
      state.pulls = [];
      state.comments = [];
      state.reactions = [];
      state.checkRuns = [];
      state.rateLimited = 0;
      return json({ ok: true });
    }

    // ---- OAuth (web) ----------------------------------------------------
    if (method === "GET" && path === "/login/oauth/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri");
      if (!redirectUri) return json({ message: "redirect_uri required" }, 400);
      const code = randomId("fake-gh-code-", 8);
      state.codes.add(code);
      const target = new URL(redirectUri);
      target.searchParams.set("code", code);
      const st = url.searchParams.get("state");
      if (st !== null) target.searchParams.set("state", st);
      return redirect(target.toString());
    }
    if (method === "POST" && path === "/login/oauth/access_token") {
      const params = await readParams(request);
      if (!params["client_id"] || !params["client_secret"]) {
        return oauthError(
          "incorrect_client_credentials",
          "The client_id and/or client_secret passed are incorrect.",
          "incorrect-client-credentials",
        );
      }
      if (params["grant_type"] === "refresh_token") {
        const refresh = params["refresh_token"] ?? "";
        if (!state.refreshTokens.delete(refresh)) {
          return oauthError("bad_refresh_token", "The refresh token passed is incorrect or expired.", "bad-refresh-token");
        }
        return issueUserTokens();
      }
      const code = params["code"] ?? "";
      if (!state.codes.delete(code)) {
        return oauthError("bad_verification_code", "The code passed is incorrect or expired.", "bad-verification-code");
      }
      return issueUserTokens();
    }

    // ---- REST -------------------------------------------------------------
    if (method === "GET" && (m = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path))) {
      if (!looksLikeJwt(bearer(request))) return unauthorized("A JSON web token could not be decoded");
      const [, owner = "", repo = ""] = m;
      if (!repoExists(gitRoot, owner, repo)) return notFound();
      return json(
        installationJson(baseUrl, baseUrl, {
          id: installationId(owner),
          appId: jwtIssuer(bearer(request)) ?? 1,
          appSlug: "fake-app",
          account: ownerAccount(owner),
          permissions: { contents: "write", pull_requests: "write", metadata: "read" },
        }),
      );
    }
    if (method === "POST" && (m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path))) {
      if (!looksLikeJwt(bearer(request))) return unauthorized("A JSON web token could not be decoded");
      const id = Number(m[1]);
      const owner = [...state.installations].find(([, v]) => v === id)?.[0];
      if (!owner) return notFound();
      let body: { repositories?: unknown; repository_ids?: unknown; permissions?: unknown } = {};
      try {
        const text = await request.text();
        if (text) body = JSON.parse(text) as typeof body;
      } catch {
        return json({ message: "Problems parsing JSON", documentation_url: DOCS, status: "400" }, 400);
      }
      const repositories = Array.isArray(body.repositories)
        ? body.repositories.filter((r): r is string => typeof r === "string").map((r) => r.toLowerCase())
        : [...state.repositoryIds]
            .filter(([key, repoId]) => key.startsWith(`${owner}/`) && Array.isArray(body.repository_ids) && body.repository_ids.includes(repoId))
            .map(([key]) => key.slice(owner.length + 1));
      const permissions = (body.permissions ?? { contents: "write", pull_requests: "write" }) as Record<string, string>;
      const token = longToken("ghs_fake_");
      const expiresAt = Date.now() + ttl;
      state.tokens.set(token, { kind: "installation", installationId: id, owner, repositories, permissions, expiresAt });
      return json(
        {
          token,
          expires_at: githubTime(expiresAt),
          permissions,
          repository_selection: "selected",
        },
        201,
      );
    }
    if (method === "GET" && path === "/user") {
      const issued = validToken(bearer(request));
      if (!issued) return unauthorized();
      if (issued.kind !== "user") return forbidden();
      return json(privateUser(baseUrl, baseUrl, userInfo()));
    }
    if (method === "GET" && (m = /^\/users\/([^/]+)$/.exec(path))) {
      const login = decodeURIComponent(m[1] ?? "");
      if (login.endsWith("[bot]")) {
        return json(publicUser(baseUrl, baseUrl, { id: state.botUserId, login, type: "Bot", name: null }));
      }
      if (login === state.user.login) return json(publicUser(baseUrl, baseUrl, userInfo()));
      return notFound();
    }
    if ((m = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(path)) && (method === "GET" || method === "POST")) {
      const [, owner = "", repo = ""] = m;
      return handlePulls(request, url, owner, repo, baseUrl);
    }

    const conversation = /^\/repos\/([^/]+)\/([^/]+)\/((?:issues|pulls|commits|check-runs)(?:\/.*)?)$/.exec(path);
    if (conversation) {
      const [, owner = "", repo = "", rest = ""] = conversation;
      return handleConversation(request, url, owner, repo, rest, baseUrl);
    }

    // ---- git smart-HTTP ---------------------------------------------------
    const gitResponse = await handleGit(request, url);
    if (gitResponse) return gitResponse;

    return notFound();
  });

  const fake: FakeGitHub = { ...server, ready };
  return fake;
};

/** Exposed for tests: `git` with an isolated config. */
export { git };
