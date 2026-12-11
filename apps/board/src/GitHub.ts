/**
 * What GitHub itself says about a feature's pull request, observed with a GitHub App installation token.
 * The bridge never trusts an agent's claim about the PR head or CI: this port is the only source for either.
 * Credentials are Redacted; failures carry a classified code, never a response body, token or key.
 */
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { createPrivateKey, type KeyObject, sign } from "node:crypto";

export class GitHubFailure extends Schema.TaggedError<GitHubFailure>()("GitHubFailure", {
  /**
   * retryable: GitHub or the network is unavailable or rate limited; try again later.
   * unconfigured: no usable app credentials. auth: GitHub rejected the credentials or their permissions.
   * missing: the pull request or repository is not visible to the installation.
   * mismatch: the pull request is not in the repository the feature targets.
   */
  kind: Schema.Literals(["retryable", "unconfigured", "auth", "missing", "mismatch"]),
  code: Schema.String,
}) {}

export interface PullRequestRef {
  /** The repository the feature targets, `owner/name`. */
  readonly repository: string;
  readonly pullRequestUrl: string;
}

export interface PullRequestObservation {
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly headSha: string;
  readonly headRef: string;
  /** `owner/name` of the head branch's repository; differs from `repository` for a fork. */
  readonly headRepository: string;
  /** GitHub's draft flag; absent when GitHub did not say. */
  readonly draft?: boolean;
}

export interface GitHubPort {
  readonly pullRequest: (ref: PullRequestRef) => Effect.Effect<PullRequestObservation, GitHubFailure>;
}

export interface GitHubAppCredentials {
  /** The app's numeric id or client id; GitHub accepts either as the JWT issuer. */
  readonly appId: string;
  readonly installationId: string;
  /** PEM private key. See `decodePrivateKeyBase64` for the base64 form held in the environment. */
  readonly privateKey: Redacted.Redacted<string>;
}

export interface GitHubOptions {
  /** Default `https://api.github.com`. */
  readonly apiUrl?: string;
  /** Test seam. */
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

const API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const SHA = /^[a-f0-9]{40,64}$/i;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const PULL_PATH = /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/;

/** Least privilege for the installation token: read pull requests, check runs and commit statuses, nothing else. */
const TOKEN_PERMISSIONS = { pull_requests: "read" } as const;

const fail = (kind: GitHubFailure["kind"], code: string): never => { throw new GitHubFailure({ kind, code }); };

/** A pull request URL on github.com in the expected repository, or a `mismatch` failure. */
export const parsePullRequestUrl = (ref: PullRequestRef): { readonly owner: string; readonly name: string; readonly number: number } => {
  if (!REPOSITORY.test(ref.repository)) return fail("mismatch", "invalid_repository");
  const url = URL.parse(ref.pullRequestUrl);
  const match = url === null ? null : PULL_PATH.exec(url.pathname);
  if (url === null || match === null || url.origin !== "https://github.com" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return fail("mismatch", "invalid_pull_request_url");
  }
  const [, owner = "", name = "", number = ""] = match;
  if (`${owner}/${name}`.toLowerCase() !== ref.repository.toLowerCase()) return fail("mismatch", "repository_mismatch");
  return { owner, name, number: Number(number) };
};

/** The PEM from the base64 form kept in `BOARD_GITHUB_PRIVATE_KEY_BASE64`. Fails closed without echoing anything. */
export const decodePrivateKeyBase64 = (encoded: Redacted.Redacted<string>): Redacted.Redacted<string> => {
  const pem = Buffer.from(Redacted.value(encoded).trim(), "base64").toString("utf8");
  if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem.trim())) return fail("unconfigured", "invalid_private_key");
  return Redacted.make(pem);
};

/** Every call fails with `unconfigured`: used where credentials are absent so verification fails closed, visibly. */
export const unconfiguredGitHub: GitHubPort = {
  pullRequest: () => Effect.fail(new GitHubFailure({ kind: "unconfigured", code: "github_not_configured" })),
};

const base64url = (input: Buffer | string) => Buffer.from(input).toString("base64url");

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;

const JSON_HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": API_VERSION, "user-agent": "board-bridge" } as const;

export const makeGitHub = (credentials: GitHubAppCredentials, options: GitHubOptions = {}): GitHubPort => {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  let key: KeyObject | null = null;
  let cached: { readonly token: Redacted.Redacted<string>; readonly expiresAt: number } | null = null;
  let inflight: Promise<Redacted.Redacted<string>> | null = null;

  const appJwt = (): string => {
    if (!/^[\w-]{1,64}$/.test(credentials.appId) || !/^\d{1,20}$/.test(credentials.installationId)) return fail("unconfigured", "invalid_app_identity");
    try {
      key ??= createPrivateKey(Redacted.value(credentials.privateKey));
      const issuedAt = Math.floor(now() / 1000);
      // Issued a minute in the past for clock drift; GitHub allows at most ten minutes of life.
      const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iat: issuedAt - 60, exp: issuedAt + 9 * 60, iss: credentials.appId }))}`;
      return `${unsigned}.${base64url(sign("RSA-SHA256", Buffer.from(unsigned), key))}`;
    } catch (error) {
      if (error instanceof GitHubFailure) throw error;
      return fail("unconfigured", "invalid_private_key");
    }
  };

  const classify = (status: number, headers: Headers): GitHubFailure => {
    if (status === 429 || (status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")))) {
      return new GitHubFailure({ kind: "retryable", code: "rate_limited" });
    }
    if (status === 401) return new GitHubFailure({ kind: "auth", code: "unauthorized" });
    if (status === 403) return new GitHubFailure({ kind: "auth", code: "forbidden" });
    if (status === 404) return new GitHubFailure({ kind: "missing", code: "not_found" });
    if (status === 422) return new GitHubFailure({ kind: "auth", code: "permissions_not_granted" });
    return new GitHubFailure({ kind: "retryable", code: `http_${status}` });
  };

  const request = async (path: string, init: { readonly method?: string; readonly authorization: string; readonly body?: string }): Promise<unknown> => {
    let response: Response;
    try {
      response = await doFetch(`${apiUrl}${path}`, {
        method: init.method ?? "GET",
        headers: { ...JSON_HEADERS, authorization: init.authorization, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      return fail("retryable", "network");
    }
    if (!response.ok) throw classify(response.status, response.headers);
    try { return await response.json(); } catch { return fail("retryable", "invalid_json"); }
  };

  const installationToken = (): Promise<Redacted.Redacted<string>> => {
    if (cached !== null && cached.expiresAt - now() > TOKEN_REFRESH_MARGIN_MS) return Promise.resolve(cached.token);
    inflight ??= (async () => {
      try {
        const body = record(await request(`/app/installations/${credentials.installationId}/access_tokens`, {
          method: "POST", authorization: `Bearer ${appJwt()}`, body: JSON.stringify({ permissions: TOKEN_PERMISSIONS }),
        }));
        const token = text(body["token"]);
        const expires = typeof body["expires_at"] === "string" ? Date.parse(body["expires_at"]) : Number.NaN;
        if (token === null || !Number.isFinite(expires)) return fail("auth", "invalid_token_response");
        const made = Redacted.make(token);
        cached = { token: made, expiresAt: expires };
        return made;
      } finally { inflight = null; }
    })();
    return inflight;
  };

  const get = async (path: string): Promise<unknown> => {
    const token = await installationToken();
    try {
      return await request(path, { authorization: `Bearer ${Redacted.value(token)}` });
    } catch (error) {
      if (error instanceof GitHubFailure && error.code === "unauthorized") cached = null; // Revoked or expired early: mint a new one next time.
      throw error;
    }
  };

  const wrap = <A>(run: () => Promise<A>): Effect.Effect<A, GitHubFailure> =>
    Effect.tryPromise({
      try: run,
      catch: (error) => error instanceof GitHubFailure ? error : new GitHubFailure({ kind: "retryable", code: "unexpected" }),
    });

  const pullRequest = async (ref: PullRequestRef): Promise<PullRequestObservation> => {
    const { owner, name, number } = parsePullRequestUrl(ref);
    const pull = record(await get(`/repos/${owner}/${name}/pulls/${number}`));
    const head = record(pull["head"]);
    const base = record(record(pull["base"])["repo"]);
    const headRepository = text(record(head["repo"])["full_name"]);
    const baseRepository = text(base["full_name"]);
    const headSha = text(head["sha"]);
    const state = pull["state"];
    if (baseRepository === null || headSha === null || !SHA.test(headSha) || (state !== "open" && state !== "closed") || typeof pull["merged"] !== "boolean") {
      return fail("retryable", "unexpected_pull_request_shape");
    }
    // A renamed or transferred repository answers for the old name; the PR must belong to the one the feature targets.
    if (baseRepository.toLowerCase() !== ref.repository.toLowerCase()) return fail("mismatch", "repository_mismatch");
    if (pull["number"] !== number) return fail("mismatch", "number_mismatch");
    return {
      repository: baseRepository, number, url: text(pull["html_url"]) ?? ref.pullRequestUrl, state, merged: pull["merged"],
      headSha: headSha.toLowerCase(), headRef: text(head["ref"]) ?? "",
      // A deleted fork has no head repo: treat as foreign, never as same-repo.
      headRepository: headRepository ?? "unknown/unknown",
      ...(typeof pull["draft"] === "boolean" ? { draft: pull["draft"] } : {}),
    };
  };

  return {
    pullRequest: (ref) => wrap(() => pullRequest(ref)),
  };
};
