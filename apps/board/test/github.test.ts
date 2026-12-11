import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { generateKeyPairSync, verify } from "node:crypto";
import { decodePrivateKeyBase64, GitHubFailure, makeGitHub, parsePullRequestUrl, unconfiguredGitHub } from "../src/GitHub.ts";

const REPO = "res-fortuitae/demo";
const PR_URL = `https://github.com/${REPO}/pull/7`;
const HEAD = "a".repeat(40);
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const TOKEN = "ghs_installation_token_value";

interface Call { readonly url: string; readonly method: string; readonly headers: Record<string, string>; readonly body: string | undefined }

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

const pullBody = (change: Record<string, unknown> = {}) => ({
  number: 7, state: "open", merged: false, html_url: PR_URL,
  head: { sha: HEAD.toUpperCase(), ref: "board/feedback", repo: { full_name: REPO } },
  base: { ref: "main", repo: { full_name: REPO } },
  ...change,
});

/** A scripted GitHub: routes by path, records every call. */
const scripted = (routes: Record<string, (call: Call) => Response>, clock = { now: Date.parse("2026-01-01T00:00:00Z") }) => {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = { url: `${url.pathname}${url.search}`, method: init?.method ?? "GET", headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body as string | undefined };
    calls.push(call);
    if (url.pathname === "/app/installations/42/access_tokens") {
      return routes["token"]?.(call) ?? json({ token: TOKEN, expires_at: new Date(clock.now + 60 * 60_000).toISOString() }, 201);
    }
    const route = Object.entries(routes).find(([prefix]) => url.pathname.startsWith(prefix))?.[1];
    return route === undefined ? json({ message: "Not Found" }, 404) : route(call);
  }) as typeof fetch;
  const github = makeGitHub(
    { appId: "123", installationId: "42", privateKey: Redacted.make(PEM) },
    { fetch: fetchImpl, now: () => clock.now, apiUrl: "https://api.github.test" },
  );
  return { github, calls, clock };
};

const run = <A>(effect: Effect.Effect<A, GitHubFailure>) => Effect.runPromise(effect.pipe(Effect.result));
const failureOf = async <A>(effect: Effect.Effect<A, GitHubFailure>) => {
  const result = await run(effect);
  if (result._tag !== "Failure") throw new Error("expected a failure");
  return result.failure;
};
const valueOf = async <A>(effect: Effect.Effect<A, GitHubFailure>) => {
  const result = await run(effect);
  if (result._tag !== "Success") throw new Error(`expected success, got ${JSON.stringify(result)}`);
  return result.success;
};

describe("GitHub App authentication", () => {
  test("signs a short-lived RS256 JWT as the app and asks for least-privilege read permissions", async () => {
    const { github, calls } = scripted({ "/repos/": () => json(pullBody()) });
    await valueOf(github.pullRequest({ repository: REPO, pullRequestUrl: PR_URL }));
    const tokenCall = calls[0]!;
    expect(tokenCall.method).toBe("POST");
    const jwt = tokenCall.headers["authorization"]!.replace("Bearer ", "");
    const [header, payload, signature] = jwt.split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string; iat: number; exp: number };
    expect(claims.iss).toBe("123");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(10 * 60);
    expect(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url"))).toBe(true);
    expect(JSON.parse(tokenCall.body!)).toEqual({ permissions: { pull_requests: "read" } });
    expect(calls[1]!.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(calls[1]!.headers["accept"]).toBe("application/vnd.github+json");
  });

  test("reuses the installation token until it nears expiry, then mints a new one", async () => {
    const { github, calls, clock } = scripted({ "/repos/": () => json(pullBody()) });
    const ref = { repository: REPO, pullRequestUrl: PR_URL };
    await valueOf(github.pullRequest(ref));
    await valueOf(github.pullRequest(ref));
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    clock.now += 56 * 60_000;
    await valueOf(github.pullRequest(ref));
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });

  test("concurrent calls share one token request", async () => {
    const { github, calls } = scripted({ "/repos/": () => json(pullBody()) });
    const ref = { repository: REPO, pullRequestUrl: PR_URL };
    await Promise.all([valueOf(github.pullRequest(ref)), valueOf(github.pullRequest(ref)), valueOf(github.pullRequest(ref))]);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  test("a missing or malformed key fails closed as unconfigured and never echoes the key", async () => {
    const broken = makeGitHub({ appId: "123", installationId: "42", privateKey: Redacted.make("not a key") }, { fetch: (() => { throw new Error("must not call GitHub"); }) as unknown as typeof fetch });
    const failure = await failureOf(broken.pullRequest({ repository: REPO, pullRequestUrl: PR_URL }));
    expect(failure.kind).toBe("unconfigured");
    expect(JSON.stringify(failure)).not.toContain("not a key");
    expect((await failureOf(unconfiguredGitHub.pullRequest({ repository: REPO, pullRequestUrl: PR_URL }))).kind).toBe("unconfigured");
    const badIdentity = makeGitHub({ appId: "123", installationId: "not-a-number", privateKey: Redacted.make(PEM) }, { fetch: (() => { throw new Error("must not call GitHub"); }) as unknown as typeof fetch });
    expect((await failureOf(badIdentity.pullRequest({ repository: REPO, pullRequestUrl: PR_URL }))).kind).toBe("unconfigured");
  });

  test("decodes the base64 environment form and rejects anything that is not a PEM key", () => {
    const encoded = Redacted.make(Buffer.from(PEM).toString("base64"));
    expect(Redacted.value(decodePrivateKeyBase64(encoded))).toBe(PEM);
    expect(() => decodePrivateKeyBase64(Redacted.make(Buffer.from("hello").toString("base64")))).toThrow();
  });

  test("an app that was not granted the permissions is an auth failure, and failures never carry a token or body", async () => {
    const { github } = scripted({ token: () => json({ message: "secret-body ghs_leak" }, 422) });
    const failure = await failureOf(github.pullRequest({ repository: REPO, pullRequestUrl: PR_URL }));
    expect(failure.kind).toBe("auth");
    expect(JSON.stringify(failure)).not.toContain("leak");
  });

  test("a rejected installation token is forgotten so the next call mints a fresh one", async () => {
    let unauthorized = true;
    const { github, calls } = scripted({ "/repos/": () => unauthorized ? json({}, 401) : json(pullBody()) });
    const ref = { repository: REPO, pullRequestUrl: PR_URL };
    expect((await failureOf(github.pullRequest(ref))).code).toBe("unauthorized");
    unauthorized = false;
    await valueOf(github.pullRequest(ref));
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });
});

describe("pull request observation", () => {
  const observe = (body: unknown, status = 200, ref = { repository: REPO, pullRequestUrl: PR_URL }, headers: Record<string, string> = {}) =>
    scripted({ "/repos/": () => json(body, status, headers) }).github.pullRequest(ref);

  test("reports the exact current head, its branch, and that it is open in the target repository", async () => {
    expect(await valueOf(observe(pullBody()))).toEqual({
      repository: REPO, number: 7, url: PR_URL, state: "open", merged: false, headSha: HEAD, headRef: "board/feedback", headRepository: REPO,
    });
  });

  test("reports closed and merged pull requests, and fork or deleted-fork heads as foreign", async () => {
    expect(await valueOf(observe(pullBody({ state: "closed", merged: true })))).toMatchObject({ state: "closed", merged: true });
    expect((await valueOf(observe(pullBody({ head: { sha: HEAD, ref: "x", repo: { full_name: "someone/else" } } })))).headRepository).toBe("someone/else");
    expect((await valueOf(observe(pullBody({ head: { sha: HEAD, ref: "x", repo: null } })))).headRepository).toBe("unknown/unknown");
  });

  test("a pull request that is not in the feature's repository is a mismatch, before and after the request", async () => {
    expect((await failureOf(observe(pullBody(), 200, { repository: REPO, pullRequestUrl: "https://github.com/evil/demo/pull/7" }))).code).toBe("repository_mismatch");
    expect((await failureOf(observe(pullBody({ base: { repo: { full_name: "evil/demo" } } })))).code).toBe("repository_mismatch");
    expect((await failureOf(observe(pullBody({ number: 8 })))).code).toBe("number_mismatch");
    for (const url of ["http://github.com/res-fortuitae/demo/pull/7", "https://github.com.evil.test/res-fortuitae/demo/pull/7", `${PR_URL}?x=1`, `${PR_URL}#frag`, `https://u:p@github.com/${REPO}/pull/7`, `https://github.com/${REPO}/issues/7`, `https://github.com/${REPO}/pull/7/files`]) {
      expect(() => parsePullRequestUrl({ repository: REPO, pullRequestUrl: url })).toThrow();
    }
    expect(parsePullRequestUrl({ repository: REPO, pullRequestUrl: "https://github.com/RES-FORTUITAE/Demo/pull/7" }).number).toBe(7);
  });

  test("classifies HTTP failures: missing, forbidden, rate limited, and server errors", async () => {
    expect((await failureOf(observe({}, 404))).kind).toBe("missing");
    expect((await failureOf(observe({}, 403))).kind).toBe("auth");
    expect((await failureOf(observe({}, 403, undefined, { "x-ratelimit-remaining": "0" }))).kind).toBe("retryable");
    expect((await failureOf(observe({}, 429))).kind).toBe("retryable");
    expect((await failureOf(observe({}, 502))).kind).toBe("retryable");
    expect((await failureOf(observe({ state: "open" }))).kind).toBe("retryable"); // Unexpected shape is never read as a success.
  });

  test("a network failure is retryable", async () => {
    const github = makeGitHub({ appId: "123", installationId: "42", privateKey: Redacted.make(PEM) }, { fetch: (() => Promise.reject(new TypeError("down"))) as unknown as typeof fetch });
    expect((await failureOf(github.pullRequest({ repository: REPO, pullRequestUrl: PR_URL }))).kind).toBe("retryable");
  });
});
