/**
 * Fake GitHub: the REST + OAuth endpoints `@lca/github` calls, and git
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
 * OAuth
 *   GET  /login/oauth/authorize                     302 → redirect_uri?code=…&state=…
 *   POST /login/oauth/access_token                  code | grant_type=refresh_token
 * Git (HTTP Basic, password = an issued token)
 *   GET  /:o/:r.git/info/refs?service=git-upload-pack|git-receive-pack
 *   POST /:o/:r.git/git-upload-pack | git-receive-pack
 * Inspection
 *   GET  /__fake/pulls   GET /__fake/refs/:o/:r   GET /__fake/tokens
 *   POST /__fake/repos {owner,name}   POST /__fake/reset
 */
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { bearer, json, randomId, readParams, redirect, serve, type FakeServer, type ListenOptions } from "./http.ts";
import { ensureRepo, git, httpBackend, listBranches, repoExists } from "./git.ts";

export const DEFAULT_GITHUB_PORT = 4102;

export type IssuedToken =
  | {
      readonly kind: "installation";
      readonly installationId: number;
      readonly owner: string;
      /** Repo names (lower-case) the token may access. */
      readonly repositories: ReadonlyArray<string>;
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
  state: "open" | "closed";
  readonly html_url: string;
  readonly author: string;
  readonly created_at: string;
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

const notFound = () => json({ message: "Not Found", documentation_url: "https://docs.github.com/rest" }, 404);
const unauthorized = (message = "Bad credentials") =>
  json({ message, documentation_url: "https://docs.github.com/rest" }, 401);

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
    installations: new Map(),
    user: { id: 1001, login: "octo-fake", name: "Octo Fake", email: "octo-fake@example.com" },
    botUserId: 41898282,
  };
  const ttl = options.installationTokenTtlMs ?? INSTALLATION_TOKEN_TTL;
  const ready = options.seed === false ? Promise.resolve() : ensureRepo(gitRoot, "acme", "sample").then(() => undefined);

  const installationId = (owner: string) => {
    const key = owner.toLowerCase();
    let id = state.installations.get(key);
    if (id === undefined) {
      id = 50000 + state.installations.size + 1;
      state.installations.set(key, id);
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

  const pullJson = (pr: FakePull, baseUrl: string) => ({
    id: pr.number + 900000,
    number: pr.number,
    state: pr.state,
    title: pr.title,
    body: pr.body,
    draft: pr.draft,
    html_url: pr.html_url,
    url: `${baseUrl}/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`,
    head: { ref: pr.head, label: `${pr.owner}:${pr.head}` },
    base: { ref: pr.base, label: `${pr.owner}:${pr.base}` },
    user: { login: pr.author },
    created_at: pr.created_at,
  });

  const handlePulls = async (request: Request, url: URL, owner: string, repo: string, baseUrl: string) => {
    const issued = validToken(bearer(request));
    if (!issued) return unauthorized();
    if (!repoExists(gitRoot, owner, repo)) return notFound();
    if (!canAccessRepo(issued, owner, repo)) {
      return json({ message: "Resource not accessible by integration" }, 403);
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
      return json(list.map((p) => pullJson(p, baseUrl)));
    }
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ message: "Problems parsing JSON" }, 400);
    }
    const title = typeof body["title"] === "string" ? body["title"] : "";
    const head = typeof body["head"] === "string" ? body["head"].replace(/^[^:]+:/, "") : "";
    const base = typeof body["base"] === "string" ? body["base"] : "";
    if (!title || !head || !base) return json({ message: "Validation Failed", errors: [{ code: "missing_field" }] }, 422);
    const branches = await listBranches(gitRoot, owner, repo);
    if (!branches[head] || !branches[base]) {
      return json({ message: "Validation Failed", errors: [{ resource: "PullRequest", field: "head", code: "invalid" }] }, 422);
    }
    if (forRepo.some((p) => p.state === "open" && p.head === head)) {
      return json(
        { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: `A pull request already exists for ${owner}:${head}.` }] },
        422,
      );
    }
    const number = forRepo.reduce((max, p) => Math.max(max, p.number), 0) + 1;
    const pr: FakePull = {
      owner,
      repo,
      number,
      title,
      body: typeof body["body"] === "string" ? body["body"] : "",
      head,
      base,
      draft: body["draft"] === true,
      state: "open",
      html_url: `${baseUrl}/${owner}/${repo}/pull/${number}`,
      author: issued.kind === "user" ? issued.login : "app[bot]",
      created_at: new Date().toISOString(),
    };
    state.pulls.push(pr);
    console.log(`[fake-github] PR #${number} ${owner}/${repo} ${head} → ${base}: ${title}`);
    return json(pullJson(pr, baseUrl), 201);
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
        return json({ error: "incorrect_client_credentials", error_description: "The client_id and/or client_secret passed are incorrect." });
      }
      if (params["grant_type"] === "refresh_token") {
        const refresh = params["refresh_token"] ?? "";
        if (!state.refreshTokens.delete(refresh)) {
          return json({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." });
        }
        return issueUserTokens();
      }
      const code = params["code"] ?? "";
      if (!state.codes.delete(code)) {
        return json({ error: "bad_verification_code", error_description: "The code passed is incorrect or expired." });
      }
      return issueUserTokens();
    }

    // ---- REST -------------------------------------------------------------
    if (method === "GET" && (m = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path))) {
      if (!looksLikeJwt(bearer(request))) return unauthorized("A JSON web token could not be decoded");
      const [, owner = "", repo = ""] = m;
      if (!repoExists(gitRoot, owner, repo)) return notFound();
      return json({
        id: installationId(owner),
        account: { login: owner, type: "Organization" },
        repository_selection: "all",
        access_tokens_url: `${baseUrl}/app/installations/${installationId(owner)}/access_tokens`,
        permissions: { contents: "write", pull_requests: "write", metadata: "read" },
      });
    }
    if (method === "POST" && (m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path))) {
      if (!looksLikeJwt(bearer(request))) return unauthorized("A JSON web token could not be decoded");
      const id = Number(m[1]);
      const owner = [...state.installations].find(([, v]) => v === id)?.[0];
      if (!owner) return notFound();
      let body: { repositories?: unknown; permissions?: unknown } = {};
      try {
        const text = await request.text();
        if (text) body = JSON.parse(text) as typeof body;
      } catch {
        return json({ message: "Problems parsing JSON" }, 400);
      }
      const repositories = Array.isArray(body.repositories)
        ? body.repositories.filter((r): r is string => typeof r === "string").map((r) => r.toLowerCase())
        : [];
      const token = longToken("ghs_fake_");
      const expiresAt = Date.now() + ttl;
      state.tokens.set(token, { kind: "installation", installationId: id, owner, repositories, expiresAt });
      return json(
        {
          token,
          expires_at: new Date(expiresAt).toISOString(),
          permissions: body.permissions ?? { contents: "write", pull_requests: "write" },
          repository_selection: "selected",
        },
        201,
      );
    }
    if (method === "GET" && path === "/user") {
      const issued = validToken(bearer(request));
      if (!issued) return unauthorized();
      if (issued.kind !== "user") return json({ message: "Resource not accessible by integration" }, 403);
      return json({ ...state.user, type: "User" });
    }
    if (method === "GET" && (m = /^\/users\/([^/]+)$/.exec(path))) {
      const login = decodeURIComponent(m[1] ?? "");
      if (login.endsWith("[bot]")) return json({ id: state.botUserId, login, type: "Bot" });
      if (login === state.user.login) return json({ ...state.user, type: "User" });
      return notFound();
    }
    if ((m = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(path)) && (method === "GET" || method === "POST")) {
      const [, owner = "", repo = ""] = m;
      return handlePulls(request, url, owner, repo, baseUrl);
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
