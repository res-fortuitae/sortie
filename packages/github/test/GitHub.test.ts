import { beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Crypto } from "@sortie/core";
import { GitHub, GitHubError, layerGitHubApp, layerGitHubOnApp, type GitHubSettings } from "../src/index.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

type Route = (req: Recorded) => Response | undefined;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const decoder = new TextDecoder();

/** In-memory HttpClient that records every request and answers from `route`. */
const memoryClient = (route: Route) => {
  const requests: Recorded[] = [];
  const client = HttpClient.make((request, url) => {
    const body = request.body._tag === "Uint8Array" ? decoder.decode(request.body.body) : "";
    const recorded: Recorded = { method: request.method, url, headers: request.headers, body };
    requests.push(recorded);
    const response = route(recorded) ?? json({ message: "Not Found" }, 404);
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const toPem = (der: ArrayBuffer, label: string) => {
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
};

let keyPair: CryptoKeyPair;
let pkcs8Pem: string;

beforeAll(async () => {
  keyPair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  pkcs8Pem = toPem((await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer, "PRIVATE KEY");
});

const settings = (overrides: Partial<GitHubSettings> = {}): GitHubSettings => ({
  appId: "12345",
  appSlug: "sortie-agent",
  privateKey: Redacted.make(pkcs8Pem),
  clientId: "Iv1.client",
  clientSecret: Redacted.make("client-secret"),
  apiUrl: "https://api.example.test",
  webUrl: "https://web.example.test",
  gitUrl: "https://git.example.test",
  ...overrides,
});

const run = <A, E>(
  effect: Effect.Effect<A, E, GitHub>,
  route: Route,
  overrides: Partial<GitHubSettings> = {},
) => {
  const mem = memoryClient(route);
  const layer = layerGitHubOnApp.pipe(Layer.provide(layerGitHubApp(settings(overrides))), Layer.provide(mem.layer));
  return { mem, promise: Effect.runPromise(Effect.exit(Effect.provide(effect, layer))) };
};

const verifyJwt = async (jwt: string) => {
  const [header, payload, signature] = jwt.split(".");
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    keyPair.publicKey,
    Crypto.fromBase64Url(signature!) as BufferSource,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return {
    ok,
    header: JSON.parse(decoder.decode(Crypto.fromBase64Url(header!))) as Record<string, unknown>,
    claims: JSON.parse(decoder.decode(Crypto.fromBase64Url(payload!))) as { iat: number; exp: number; iss: string },
  };
};

const longToken = `ghs_${"a".repeat(516)}`;

const installationRoutes =
  (expiresInMs: number, counter: { issued: number }): Route =>
  (req) => {
    if (req.method === "GET" && req.url.pathname === "/repos/acme/sample/installation") return json({ id: 777 });
    if (req.method === "POST" && req.url.pathname === "/app/installations/777/access_tokens") {
      counter.issued++;
      return json(
        { token: `${longToken}${counter.issued}`, expires_at: new Date(Date.now() + expiresInMs).toISOString() },
        201,
      );
    }
    return undefined;
  };

const failure = <A, E>(exit: import("effect/Exit").Exit<A, E>): E => {
  if (exit._tag !== "Failure") throw new Error("expected failure");
  const reason = exit.cause.reasons[0];
  if (!reason || reason._tag !== "Fail") throw new Error(`expected typed failure, got ${String(exit.cause)}`);
  return reason.error;
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("installation tokens", () => {
  test("looks up a repository's default branch using its installation token", async () => {
    const counter = { issued: 0 };
    const install = installationRoutes(60 * 60 * 1000, counter);
    const { mem, promise } = run(
      Effect.flatMap(GitHub, (gh) => gh.defaultBranch({ owner: "acme", name: "sample" })),
      (req) => req.url.pathname === "/repos/acme/sample"
        ? json({ default_branch: "master" })
        : install(req),
    );
    expect(await promise).toMatchObject({ _tag: "Success", value: "master" });
    expect(mem.requests.at(-1)?.headers.authorization).toBe(`Bearer ${longToken}1`);
  });
  test("signs a valid RS256 App JWT and requests a repo-scoped token", async () => {
    const counter = { issued: 0 };
    const { mem, promise } = run(
      Effect.gen(function* () {
        const gh = yield* GitHub;
        return yield* gh.installationToken({ owner: "acme", name: "sample" });
      }),
      installationRoutes(60 * 60 * 1000, counter),
    );
    const exit = await promise;
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") {
      expect(exit.value.token).toBe(`${longToken}1`);
      expect(exit.value.token.length).toBeGreaterThan(500);
    }

    const [lookup, issue] = mem.requests;
    expect(lookup!.headers["accept"]).toBe("application/vnd.github+json");
    expect(lookup!.headers["x-github-api-version"]).toBe("2026-03-10");
    expect(lookup!.headers["user-agent"]).toBeTruthy();
    const jwt = lookup!.headers["authorization"]!.replace(/^Bearer /, "");
    const verified = await verifyJwt(jwt);
    expect(verified.ok).toBe(true);
    expect(verified.header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(verified.claims.iss).toBe("12345");
    const now = Math.floor(Date.now() / 1000);
    expect(Math.abs(verified.claims.iat - (now - 60))).toBeLessThanOrEqual(2);
    expect(verified.claims.exp - verified.claims.iat).toBe(600);

    expect(JSON.parse(issue!.body)).toEqual({
      repositories: ["sample"],
      permissions: { contents: "write", pull_requests: "write" },
    });
  });

  test("caches tokens per repo until 5 minutes before expiry", async () => {
    const counter = { issued: 0 };
    const { promise } = run(
      Effect.gen(function* () {
        const gh = yield* GitHub;
        const a = yield* gh.installationToken({ owner: "acme", name: "sample" });
        const b = yield* gh.installationToken({ owner: "acme", name: "sample" });
        return [a.token, b.token];
      }),
      installationRoutes(60 * 60 * 1000, counter),
    );
    const exit = await promise;
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") expect(exit.value[0]).toBe(exit.value[1]!);
    expect(counter.issued).toBe(1);

    // A token expiring within the margin is not reused.
    const shortCounter = { issued: 0 };
    const short = run(
      Effect.gen(function* () {
        const gh = yield* GitHub;
        yield* gh.installationToken({ owner: "acme", name: "sample" });
        yield* gh.installationToken({ owner: "acme", name: "sample" });
      }),
      installationRoutes(4 * 60 * 1000, shortCounter),
    );
    expect((await short.promise)._tag).toBe("Success");
    expect(shortCounter.issued).toBe(2);
  });

  test("not installed → GitHubError 404", async () => {
    const { promise } = run(
      GitHub.use((gh) => gh.installationToken({ owner: "acme", name: "nope" })),
      () => undefined,
    );
    const error = failure(await promise);
    expect(error).toBeInstanceOf(GitHubError);
    expect(error.status).toBe(404);
    expect(error.message).toContain("not installed");
  });

  test("rejects PKCS#1 keys with an openssl hint", async () => {
    const { mem, promise } = run(
      GitHub.use((gh) => gh.installationToken({ owner: "acme", name: "sample" })),
      () => undefined,
      { privateKey: Redacted.make("-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----\n") },
    );
    const error = failure(await promise);
    expect(error._tag).toBe("GitHubError");
    expect(error.message).toContain("openssl pkcs8 -topk8 -nocrypt");
    expect(mem.requests.length).toBe(0);
  });

  test("accepts PEM with escaped \\n newlines", async () => {
    const { promise } = run(
      GitHub.use((gh) => gh.installationToken({ owner: "acme", name: "sample" })),
      installationRoutes(60 * 60 * 1000, { issued: 0 }),
      { privateKey: Redacted.make(pkcs8Pem.replace(/\n/g, "\\n")) },
    );
    expect((await promise)._tag).toBe("Success");
  });
});

describe("user OAuth", () => {
  test("authorize URL", async () => {
    const { promise } = run(
      GitHub.useSync((gh) => gh.userAuthorizeUrl({ redirectUri: "https://w/cb", state: "s t" })),
      () => undefined,
    );
    const exit = await promise;
    if (exit._tag !== "Success") throw new Error("failed");
    const url = new URL(exit.value);
    expect(url.origin + url.pathname).toBe("https://web.example.test/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("Iv1.client");
    expect(url.searchParams.get("redirect_uri")).toBe("https://w/cb");
    expect(url.searchParams.get("state")).toBe("s t");
  });

  test("exchanges a code into an OAuthGrant with epoch-ms expiries", async () => {
    const before = Date.now();
    const { mem, promise } = run(
      GitHub.use((gh) => gh.exchangeUserCode({ code: "abc", redirectUri: "https://w/cb" })),
      (req) =>
        req.url.pathname === "/login/oauth/access_token"
          ? json({
              access_token: "ghu_user",
              expires_in: 28800,
              refresh_token: "ghr_refresh",
              refresh_token_expires_in: 15897600,
              scope: "",
              token_type: "bearer",
            })
          : undefined,
    );
    const exit = await promise;
    if (exit._tag !== "Success") throw new Error(String(exit.cause));
    expect(exit.value.accessToken).toBe("ghu_user");
    expect(exit.value.refreshToken).toBe("ghr_refresh");
    expect(exit.value.expiresAt! - before).toBeGreaterThanOrEqual(28800 * 1000);
    expect(exit.value.expiresAt! - before).toBeLessThan(28800 * 1000 + 5000);
    expect(exit.value.refreshTokenExpiresAt! - before).toBeGreaterThanOrEqual(15897600 * 1000);
    const req = mem.requests[0]!;
    expect(req.headers["accept"]).toBe("application/json");
    const params = new URLSearchParams(req.body);
    expect(params.get("client_id")).toBe("Iv1.client");
    expect(params.get("client_secret")).toBe("client-secret");
    expect(params.get("code")).toBe("abc");
    expect(params.get("redirect_uri")).toBe("https://w/cb");
  });

  test("maps 200 { error } responses to GitHubError", async () => {
    const { promise } = run(
      GitHub.use((gh) => gh.refreshUserToken("ghr_used")),
      () =>
        json({
          error: "bad_refresh_token",
          error_description: "The refresh token passed is incorrect or expired.",
        }),
    );
    const error = failure(await promise);
    expect(error._tag).toBe("GitHubError");
    expect(error.operation).toBe("refreshUserToken");
    expect(error.message).toContain("bad_refresh_token");
    expect(error.message).toContain("incorrect or expired");
  });

  test("refresh sends grant_type=refresh_token", async () => {
    const { mem, promise } = run(
      GitHub.use((gh) => gh.refreshUserToken("ghr_1")),
      () => json({ access_token: "ghu_2", expires_in: 28800, refresh_token: "ghr_2", refresh_token_expires_in: 100 }),
    );
    const exit = await promise;
    expect(exit._tag).toBe("Success");
    const params = new URLSearchParams(mem.requests[0]!.body);
    expect(params.get("grant_type")).toBe("refresh_token");
    expect(params.get("refresh_token")).toBe("ghr_1");
  });
});

describe("users, bot, PRs", () => {
  test("getAuthenticatedUser builds the noreply email", async () => {
    const { mem, promise } = run(
      GitHub.use((gh) => gh.getAuthenticatedUser("ghu_user")),
      (req) => (req.url.pathname === "/user" ? json({ id: 42, login: "octo", name: null }) : undefined),
    );
    const exit = await promise;
    if (exit._tag !== "Success") throw new Error(String(exit.cause));
    expect(exit.value).toEqual({ id: 42, login: "octo", noreplyEmail: "42+octo@users.noreply.github.com" });
    expect(mem.requests[0]!.headers["authorization"]).toBe("Bearer ghu_user");
  });

  test("botIdentity is fetched once (authenticated with the installation token) and cached", async () => {
    const counter = { issued: 0 };
    const installation = installationRoutes(60 * 60 * 1000, counter);
    const { mem, promise } = run(
      Effect.gen(function* () {
        const gh = yield* GitHub;
        const a = yield* gh.botIdentity({ owner: "acme", name: "sample" });
        const b = yield* gh.botIdentity({ owner: "acme", name: "sample" });
        return [a, b] as const;
      }),
      (req) =>
        decodeURIComponent(req.url.pathname) === "/users/sortie-agent[bot]"
          ? json({ id: 99, login: "sortie-agent[bot]" })
          : installation(req),
    );
    const exit = await promise;
    if (exit._tag !== "Success") throw new Error(String(exit.cause));
    expect(exit.value[0]).toEqual({ name: "sortie-agent[bot]", email: "99+sortie-agent[bot]@users.noreply.github.com" });
    expect(exit.value[1]).toEqual(exit.value[0]);
    const botLookups = mem.requests.filter((r) => decodeURIComponent(r.url.pathname) === "/users/sortie-agent[bot]");
    expect(botLookups.length).toBe(1);
    expect(botLookups[0]!.headers["authorization"]).toBe(`Bearer ${longToken}1`);
  });

  test("find + create pull requests", async () => {
    const pulls: Array<{ number: number; html_url: string; head: string }> = [];
    const { mem, promise } = run(
      Effect.gen(function* () {
        const gh = yield* GitHub;
        const none = yield* gh.findOpenPullRequest("tok", { owner: "acme", name: "sample", head: "agent/eng-1" });
        const created = yield* gh.createPullRequest("tok", {
          owner: "acme",
          name: "sample",
          head: "agent/eng-1",
          base: "main",
          title: "T",
          body: "B",
          draft: true,
        });
        const found = yield* gh.findOpenPullRequest("tok", { owner: "acme", name: "sample", head: "agent/eng-1" });
        return { none, created, found };
      }),
      (req) => {
        if (req.url.pathname !== "/repos/acme/sample/pulls") return undefined;
        if (req.method === "GET") {
          const head = req.url.searchParams.get("head");
          return json(pulls.filter((p) => `acme:${p.head}` === head));
        }
        const body = JSON.parse(req.body) as { head: string };
        const pr = { number: pulls.length + 1, html_url: `https://web/acme/sample/pull/${pulls.length + 1}`, head: body.head };
        pulls.push(pr);
        return json(pr, 201);
      },
    );
    const exit = await promise;
    if (exit._tag !== "Success") throw new Error(String(exit.cause));
    expect(Option.isNone(exit.value.none)).toBe(true);
    // This call opened it.
    expect(exit.value.created).toEqual({ number: 1, url: "https://web/acme/sample/pull/1", created: true });
    expect(exit.value.found).toEqual(Option.some({ number: 1, url: "https://web/acme/sample/pull/1" }));
    const get = mem.requests[0]!;
    expect(get.url.searchParams.get("state")).toBe("open");
    expect(get.url.searchParams.get("head")).toBe("acme:agent/eng-1");
    expect(JSON.parse(mem.requests[1]!.body)).toEqual({
      title: "T",
      head: "agent/eng-1",
      base: "main",
      body: "B",
      draft: true,
    });
  });

  test("non-2xx responses carry status and message", async () => {
    const { promise } = run(
      GitHub.use((gh) =>
        gh.createPullRequest("tok", { owner: "acme", name: "sample", head: "h", base: "main", title: "t", body: "", draft: false }),
      ),
      () => json({ message: "Validation Failed" }, 403),
    );
    const error = failure(await promise);
    expect(error.status).toBe(403);
    expect(error.message).toContain("Validation Failed");
  });

  test("gitRemote", async () => {
    const { promise } = run(
      GitHub.useSync((gh) => gh.gitRemote({ owner: "acme", name: "sample" })),
      () => undefined,
      { gitUrl: "http://localhost:4102/" },
    );
    const exit = await promise;
    if (exit._tag !== "Success") throw new Error("failed");
    expect(exit.value).toBe("http://localhost:4102/acme/sample.git");
  });
});
