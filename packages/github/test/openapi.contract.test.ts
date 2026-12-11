/**
 * Contract test against GitHub's OFFICIAL REST description
 * (github/rest-api-description, vendored subset in
 * `fixtures/github-openapi.subset.json`, produced by
 * `scripts/extract-openapi.ts` with the `X-GitHub-Api-Version` we send applied).
 *
 * 1. Every request `@sortie/github` sends (captured by an in-memory HttpClient) is
 *    matched to a documented operation and checked: method, path params, query
 *    params (declared + schema-valid), required headers, JSON body against the
 *    operation's `requestBody` schema.
 * 2. The in-memory server answers with the description's own response
 *    `examples`, so every response our decoders accept is spec-shaped, and the
 *    decoded values are asserted.
 *
 * The OAuth endpoints (`github.com/login/oauth/*`) are not part of the REST
 * description; see `src/testing/OAuthDocs.ts` and the last describe block.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { GitHub, GITHUB_API_VERSION, layerGitHubApp, layerGitHubOnApp, type GitHubSettings } from "../src/index.ts";
import { findOperation, loadGitHubOpenApiSubset, validate } from "../src/testing/OpenApi.ts";
import * as OAuthDocs from "../src/testing/OAuthDocs.ts";

const doc = await loadGitHubOpenApiSubset();
const decoder = new TextDecoder();

interface Captured {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly contentType: string | undefined;
  readonly body: string;
}

const example = (path: string, method: string, status: string, name?: string): unknown => {
  const media = doc.paths[path]?.[method]?.responses[status]?.content?.["application/json"];
  const examples = media?.examples ?? {};
  const picked = name ? examples[name] : Object.values(examples)[0];
  if (!picked) throw new Error(`no example ${method} ${path} ${status} ${name ?? ""}`);
  return structuredClone(picked.value);
};

/** In-memory GitHub that answers each documented operation with its spec example. */
const specServer = (userExample: string, botExample: string) => {
  const captured: Captured[] = [];
  const client = HttpClient.make((request, url) => {
    const body =
      request.body._tag === "Uint8Array" ? decoder.decode(request.body.body) : request.body._tag === "Empty" ? "" : "<stream>";
    const contentType = request.body._tag === "Empty" ? undefined : request.body.contentType;
    captured.push({ method: request.method, url, headers: request.headers, contentType, body });
    const op = findOperation(doc, request.method, url.pathname);
    let response: Response;
    if (!op) {
      response = Response.json(OAuthDocs.successResponse(), { status: 200 });
    } else {
      const status = Object.keys(op.operation.responses).find((s) => s.startsWith("2"))!;
      const name =
        op.template === "/user" ? userExample : op.template === "/users/{username}" ? botExample : undefined;
      response = Response.json(example(op.template, op.method, status, name), { status: Number(status) });
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return { captured, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

let privateKey: string;
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
});

const settings = (): GitHubSettings => ({
  appId: "12345",
  appSlug: "octo-app",
  privateKey: Redacted.make(privateKey),
  clientId: "Iv1.8a61f9b3a7aba766",
  clientSecret: Redacted.make("secret"),
  apiUrl: "https://api.github.com",
  webUrl: "https://github.com",
  gitUrl: "https://github.com",
});

/** Runs every REST method of the package once against the spec server. */
const exerciseAll = async (userExample: string, botExample: string) => {
  const server = specServer(userExample, botExample);
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const gh = yield* GitHub;
      const repo = { owner: "octocat", name: "Hello-World" };
      const token = yield* gh.installationToken(repo);
      const user = yield* gh.getAuthenticatedUser("ghu_user");
      const bot = yield* gh.botIdentity({ owner: "acme", name: "sample" });
      const found = yield* gh.findOpenPullRequest(token.token, { ...repo, head: "new-topic" });
      const created = yield* gh.createPullRequest(token.token, {
        ...repo,
        head: "new-topic",
        base: "master",
        title: "Amazing new feature",
        body: "Please pull these awesome changes in!",
        draft: true,
      });
      return { token, user, bot, found, created };
    }).pipe(Effect.provide(layerGitHubOnApp.pipe(Layer.provide(layerGitHubApp(settings())), Layer.provide(server.layer)))),
  );
  return { ...result, captured: server.captured };
};

describe("vendored description", () => {
  test("is the version we send", () => {
    const info = doc.info as { "x-github-api-version": string; "x-github-breaking-change-versions": string[] };
    expect(info["x-github-api-version"]).toBe(GITHUB_API_VERSION);
    // A dated version GitHub publishes breaking changes for (2022-11-28 is the unpatched baseline).
    expect([...info["x-github-breaking-change-versions"], "2022-11-28"]).toContain(GITHUB_API_VERSION);
  });

  test("validator sanity: spec examples validate against their schemas (modulo GitHub's own stale examples)", () => {
    // GitHub's examples for `label` / `team` predate `archived_at`, `archived_by`
    // and `team.type` becoming required: known upstream drift, pinned here so a
    // new divergence (or a validator bug) fails loudly.
    const knownUpstreamDrift = [
      /labels\[0\]: missing required property "archived_at"$/,
      /labels\[0\]: missing required property "archived_by"$/,
      /requested_teams\[0\]: missing required property "type"$/,
    ];
    let checked = 0;
    for (const [path, methods] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        for (const [status, response] of Object.entries(op.responses)) {
          for (const media of Object.values(response.content ?? {})) {
            for (const [name, ex] of Object.entries(media.examples ?? {})) {
              checked++;
              const errors = validate(doc, media.schema!, ex.value).filter(
                (e) => !knownUpstreamDrift.some((re) => re.test(e)),
              );
              expect({ op: `${method} ${path} ${status} ${name}`, errors }).toEqual({
                op: `${method} ${path} ${status} ${name}`,
                errors: [],
              });
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(8);
  });

  test("validator rejects off-spec values", () => {
    const tokenSchema = { $ref: "#/components/schemas/installation-token" };
    expect(validate(doc, tokenSchema, { token: "x" })).toEqual(['$: missing required property "expires_at"']);
    expect(validate(doc, tokenSchema, { token: 1, expires_at: "z" })[0]).toContain("expected string");
    const body = doc.paths["/app/installations/{installation_id}/access_tokens"]!["post"]!.requestBody!.content[
      "application/json"
    ]!.schema!;
    expect(validate(doc, body, { permissions: { contents: "admin" } })[0]).toContain("not in enum");
    expect(validate(doc, { $ref: "#/components/schemas/public-user" }, { ...(example("/users/{username}", "get", "200") as object), extra: 1 })).toContain(
      '$: unexpected property "extra"',
    );
    expect(validate(doc, { type: "string" }, null)).toEqual(["$: null is not allowed"]);
    expect(validate(doc, { type: "string", nullable: true }, null)).toEqual([]);
  });
});

describe("requests @sortie/github sends", () => {
  test("every request is a documented operation with valid params, headers and body", async () => {
    const { captured } = await exerciseAll(
      "response-with-public-and-private-profile-information",
      "default-response",
    );
    const restCalls = captured.filter((c) => c.url.host === "api.github.com");
    const seen = new Set<string>();
    for (const req of restCalls) {
      const op = findOperation(doc, req.method, req.url.pathname);
      expect(op, `${req.method} ${req.url.pathname} is documented`).toBeDefined();
      if (!op) continue;
      const label = `${op.method.toUpperCase()} ${op.template}`;
      seen.add(label);

      // Path params: every declared one bound, non-empty.
      for (const p of op.operation.parameters.filter((p) => p.in === "path")) {
        expect(op.pathParams[p.name], `${label} path param ${p.name}`).toBeTruthy();
        if (p.schema) expect(validate(doc, p.schema, p.schema["type"] === "integer" ? Number(op.pathParams[p.name]) : op.pathParams[p.name])).toEqual([]);
      }
      // Query params: declared and schema-valid.
      const declared = new Map(op.operation.parameters.filter((p) => p.in === "query").map((p) => [p.name, p]));
      for (const [name, value] of req.url.searchParams) {
        const param = declared.get(name);
        expect(param, `${label} query param ${name} is declared`).toBeDefined();
        if (param?.schema) expect(validate(doc, param.schema, param.schema["type"] === "integer" ? Number(value) : value)).toEqual([]);
      }
      // Headers GitHub requires/recommends for every REST call
      // (docs.github.com/rest/using-the-rest-api/getting-started-with-the-rest-api).
      expect(req.headers["user-agent"], `${label} User-Agent (required)`).toBeTruthy();
      expect(req.headers["accept"]).toBe("application/vnd.github+json");
      expect(req.headers["x-github-api-version"]).toBe(GITHUB_API_VERSION);
      // Auth: the two `apps/*` operations require an App JWT; /user and the
      // pulls endpoints a token; GET /users/{username} is public.
      const auth = req.headers["authorization"];
      if (op.operation.operationId.startsWith("apps/")) expect(auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      // The bot lookup is authenticated with the installation token (rate limits).
      else if (op.template === "/users/{username}") expect(auth).toMatch(/^Bearer ghs_/);
      else expect(auth).toMatch(/^Bearer \S+$/);

      // Body.
      const rb = op.operation.requestBody;
      if (req.body === "") {
        expect(rb?.required ?? false, `${label} body required`).toBe(false);
      } else {
        expect(rb, `${label} accepts a body`).toBeDefined();
        expect(req.contentType).toBe("application/json");
        const schema = rb!.content["application/json"]!.schema!;
        expect({ label, errors: validate(doc, schema, JSON.parse(req.body)) }).toEqual({ label, errors: [] });
      }
    }
    expect([...seen].sort()).toEqual(
      [
        "GET /repos/{owner}/{repo}/installation",
        "POST /app/installations/{installation_id}/access_tokens",
        "GET /user",
        "GET /users/{username}",
        "GET /repos/{owner}/{repo}/pulls",
        "POST /repos/{owner}/{repo}/pulls",
      ].sort(),
    );
  });
});

describe("decoders accept the description's response examples", () => {
  for (const [userExample, botExample] of [
    ["response-with-public-and-private-profile-information", "default-response"],
    ["response-with-public-profile-information", "response-with-git-hub-plan-information"],
  ] as const) {
    test(`/user=${userExample}, /users=${botExample}`, async () => {
      const r = await exerciseAll(userExample, botExample);
      const tokenEx = example("/app/installations/{installation_id}/access_tokens", "post", "201") as {
        token: string;
        expires_at: string;
      };
      expect(r.token.token).toBe(tokenEx.token);
      expect(r.token.expiresAt).toBe(Date.parse(tokenEx.expires_at));

      const userEx = example("/user", "get", "200", userExample) as { id: number; login: string; name: string | null };
      expect(r.user.id).toBe(userEx.id);
      expect(r.user.login).toBe(userEx.login);
      expect(r.user.name).toBe(userEx.name ?? undefined);
      expect(r.user.noreplyEmail).toBe(`${userEx.id}+${userEx.login}@users.noreply.github.com`);

      const botEx = example("/users/{username}", "get", "200", botExample) as { id: number };
      expect(r.bot).toEqual({ name: "octo-app[bot]", email: `${botEx.id}+octo-app[bot]@users.noreply.github.com` });

      const listEx = example("/repos/{owner}/{repo}/pulls", "get", "200") as Array<{ number: number; html_url: string; draft?: boolean }>;
      // GitHub's draft flag is kept as GitHub reports it.
      expect(r.found).toEqual(Option.some({ number: listEx[0]!.number, url: listEx[0]!.html_url, ...(listEx[0]!.draft === undefined ? {} : { draft: listEx[0]!.draft }) }));
      const prEx = example("/repos/{owner}/{repo}/pulls", "post", "201") as { number: number; html_url: string; draft?: boolean };
      expect(r.created).toEqual({ number: prEx.number, url: prEx.html_url, ...(prEx.draft === undefined ? {} : { draft: prEx.draft }), created: true });
    });
  }
});

// ---------------------------------------------------------------------------
// OAuth (not in the REST description) — documented shapes, see fixture.
// ---------------------------------------------------------------------------

describe("user OAuth vs documented shapes", () => {
  const capture = async <A>(f: (gh: GitHub["Service"]) => Effect.Effect<A, unknown>, response: unknown) => {
    const captured: Captured[] = [];
    const client = HttpClient.make((request, url) => {
      const body = request.body._tag === "Uint8Array" ? decoder.decode(request.body.body) : "";
      const contentType = request.body._tag === "Empty" ? undefined : request.body.contentType;
      captured.push({ method: request.method, url, headers: request.headers, contentType, body });
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(response)));
    });
    const exit = await Effect.runPromise(
      Effect.exit(
        Effect.flatMap(GitHub, f).pipe(
          Effect.provide(layerGitHubOnApp.pipe(Layer.provide(layerGitHubApp(settings())), Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))),
        ),
      ),
    );
    return { exit, captured };
  };

  test("authorize URL uses only documented parameters", async () => {
    const { exit } = await capture(
      (gh) => Effect.succeed(gh.userAuthorizeUrl({ redirectUri: "https://cp.example/cb", state: "s1" })),
      {},
    );
    if (exit._tag !== "Success") throw new Error("authorize url failed");
    const url = new URL(exit.value);
    expect(`${url.origin}${url.pathname}`).toBe(OAuthDocs.AUTHORIZE_URL);
    for (const name of url.searchParams.keys()) expect(OAuthDocs.AUTHORIZE_PARAMS).toContain(name);
    for (const name of OAuthDocs.AUTHORIZE_REQUIRED) expect(url.searchParams.get(name)).toBeTruthy();
  });

  test("code exchange: documented params, form-encoded, JSON accept; documented response decodes", async () => {
    const { exit, captured } = await capture(
      (gh) => gh.exchangeUserCode({ code: "abc", redirectUri: "https://cp.example/cb" }),
      OAuthDocs.successResponse(),
    );
    const [req] = captured;
    expect(`${req!.url.origin}${req!.url.pathname}`).toBe(OAuthDocs.ACCESS_TOKEN_URL);
    expect(req!.method).toBe("POST");
    expect(req!.headers["accept"]).toBe("application/json");
    expect(req!.contentType).toBe("application/x-www-form-urlencoded");
    const params = new URLSearchParams(req!.body);
    for (const name of params.keys()) expect(OAuthDocs.EXCHANGE_PARAMS).toContain(name);
    for (const name of OAuthDocs.EXCHANGE_REQUIRED) expect(params.get(name)).toBeTruthy();
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") {
      expect(exit.value.accessToken.startsWith("ghu_")).toBe(true);
      expect(exit.value.refreshToken?.startsWith("ghr_")).toBe(true);
      expect(exit.value.expiresAt! - Date.now()).toBeGreaterThan(28_790_000);
      expect(exit.value.refreshTokenExpiresAt! - Date.now()).toBeGreaterThan(15_897_590_000);
    }
  });

  test("refresh: documented params", async () => {
    const { exit, captured } = await capture((gh) => gh.refreshUserToken("ghr_old"), OAuthDocs.successResponse());
    expect(exit._tag).toBe("Success");
    const params = new URLSearchParams(captured[0]!.body);
    for (const name of params.keys()) expect(OAuthDocs.REFRESH_PARAMS).toContain(name);
    for (const name of OAuthDocs.REFRESH_REQUIRED) expect(params.get(name)).toBeTruthy();
    expect(params.get("grant_type")).toBe("refresh_token");
  });

  for (const error of OAuthDocs.ERROR_RESPONSES) {
    test(`documented error ${error.error} (HTTP 200 body) → GitHubError`, async () => {
      const { exit } = await capture((gh) => gh.exchangeUserCode({ code: "x", redirectUri: "https://cp.example/cb" }), error);
      expect(exit._tag).toBe("Failure");
      expect(String(exit._tag === "Failure" ? exit.cause : "")).toContain(error.error);
    });
  }
});
