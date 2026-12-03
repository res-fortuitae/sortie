import { beforeAll, describe, expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import {
  GITHUB_API_PERMISSIONS,
  GITHUB_API_VERSION,
  GitHubApi,
  layerGitHubApiOnApp,
  layerGitHubApp,
  rateLimitWait,
  type GitHubSettings,
  type InstalledRepo,
} from "../src/index.ts";
import { findOperation, loadGitHubOpenApiSubset, validate } from "../src/testing/OpenApi.ts";

const doc = await loadGitHubOpenApiSubset();
const repo: InstalledRepo = { installationId: 77, repositoryId: 1296269, owner: "octocat", name: "Hello-World" };
const SHA = "ce587453ced02b1526dfb4cb910479d431683101";

interface Sent {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}
type Route = (sent: Sent) => Response | undefined;

let privateKey: string;
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
});

const settings = (): GitHubSettings => ({
  appId: "12345",
  appSlug: "octo-app",
  privateKey: Redacted.make(privateKey),
  clientId: "c",
  clientSecret: Redacted.make("s"),
  apiUrl: "https://api.github.com",
  webUrl: "https://github.com",
  gitUrl: "https://github.com",
});

/** The description's own example, else the least that decodes. */
const example = (sent: Sent): Response => {
  const op = findOperation(doc, sent.method, sent.url.pathname);
  if (!op) return Response.json({ message: "Not Found" }, { status: 404 });
  const status = Object.keys(op.operation.responses).find((s) => s.startsWith("2"))!;
  const value = Object.values(op.operation.responses[status]?.content?.["application/json"]?.examples ?? {})[0]?.value;
  // The description's token expired in 2016.
  const live = sent.url.pathname.endsWith("/access_tokens") ? { token: "ghs_1", expires_at: new Date(Date.now() + 3_600_000).toISOString() } : value;
  return Response.json(live, { status: Number(status) });
};

const run = <A, E>(use: (api: GitHubApi["Service"]) => Effect.Effect<A, E>, route: Route = () => undefined) => {
  const sent: Array<Sent> = [];
  const client = HttpClient.make((request, url) => {
    const captured: Sent = {
      method: request.method,
      url,
      headers: request.headers,
      body: request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
    };
    sent.push(captured);
    return Effect.succeed(HttpClientResponse.fromWeb(request, route(captured) ?? example(captured)));
  });
  const layer = layerGitHubApiOnApp.pipe(Layer.provide(layerGitHubApp(settings())), Layer.provide(Layer.succeed(HttpClient.HttpClient, client)));
  const result = Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* GitHubApi);
    }).pipe(Effect.provide(layer)),
  );
  return result.then((value) => ({ value, sent }));
};

const output = { title: "t", summary: "s" };

const exerciseAll = (api: GitHubApi["Service"]) =>
  Effect.all({
    bot: api.botUserId(repo),
    created: api.createComment(repo, 1, "hello"),
    updated: api.updateComment(repo, 1, "hello"),
    listed: api.listComments(repo, 1, { page: 2, updatedSince: 1_700_000_000_123 }),
    issue: api.react(repo, { _tag: "Issue", number: 1 }, "eyes"),
    comment: api.react(repo, { _tag: "IssueComment", commentId: 1 }, "eyes"),
    review: api.react(repo, { _tag: "ReviewComment", commentId: 1 }, "confused"),
    pull: api.getPullRequest(repo, 1347),
    checks: api.listCheckRuns(repo, SHA, "Sortie"),
    started: api.createCheckRun(repo, { name: "Sortie", headSha: SHA, externalId: "k", conclusion: null, output }),
    finished: api.createCheckRun(repo, { name: "Sortie", headSha: SHA, externalId: "k", conclusion: "success", output }),
    changed: api.updateCheckRun(repo, 4, { conclusion: "cancelled", output }),
  });

describe("against GitHub's description", () => {
  test("every request is documented, with valid parameters and body; the examples decode", async () => {
    const { value, sent } = await run(exerciseAll);
    expect(value.created).toMatchObject({ id: 1, authorId: 1, authorLogin: "octocat" });
    expect(value.pull.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(value.checks.length).toBeGreaterThan(0);
    for (const request of sent) {
      const op = findOperation(doc, request.method, request.url.pathname);
      const label = `${request.method} ${request.url.pathname}`;
      expect(op, label).toBeDefined();
      if (!op) continue;
      for (const [name, value] of request.url.searchParams) {
        const parameter = op.operation.parameters.find((p) => p.in === "query" && p.name === name);
        expect(parameter, `${label} ?${name}`).toBeDefined();
        if (parameter?.schema) {
          expect(validate(doc, parameter.schema, parameter.schema["type"] === "integer" ? Number(value) : value)).toEqual([]);
        }
      }
      expect(request.headers["x-github-api-version"]).toBe(GITHUB_API_VERSION);
      expect(request.headers["user-agent"]).toBeTruthy();
      if (request.body !== "") {
        const schema = op.operation.requestBody?.content["application/json"]?.schema;
        expect(schema, label).toBeDefined();
        if (schema) expect({ label, errors: validate(doc, schema, JSON.parse(request.body)) }).toEqual({ label, errors: [] });
      }
    }
    expect(sent.find((r) => r.url.searchParams.has("since"))?.url.searchParams.get("since")).toBe("2023-11-14T22:13:20Z");
  });

  test("one token for everything: this repository, these permissions, no contents", async () => {
    const { sent } = await run(exerciseAll);
    const minted = sent.filter((r) => r.url.pathname.endsWith("/access_tokens"));
    expect(minted).toHaveLength(1);
    expect(minted[0]?.url.pathname).toBe("/app/installations/77/access_tokens");
    expect(JSON.parse(minted[0]?.body ?? "")).toEqual({ repository_ids: [1296269], permissions: GITHUB_API_PERMISSIONS });
    expect(GITHUB_API_PERMISSIONS).not.toHaveProperty("contents");
  });
});

const tokenOnly = (then: (sent: Sent) => Response): Route => (sent) =>
  sent.url.pathname.endsWith("/access_tokens") ? undefined : then(sent);

describe("failures", () => {
  const failing = (response: () => Response) =>
    run((api) => Effect.flip(api.createComment(repo, 1, "x")), tokenOnly(response)).then(({ value }) => value);
  const message = (text: string) => JSON.stringify({ message: text });

  test("status → kind", async () => {
    const kind = async (status: number) => (await failing(() => new Response(message("no"), { status }))).kind;
    expect(await kind(401)).toBe("unauthorized");
    expect(await kind(403)).toBe("forbidden");
    expect(await kind(404)).toBe("not_found");
    expect(await kind(410)).toBe("not_found");
    expect(await kind(422)).toBe("invalid");
    expect(await kind(502)).toBe("server");
    expect((await failing(() => new Response("not json", { status: 201 }))).kind).toBe("unexpected_response");
  });

  test("rate limits say how long to wait", async () => {
    expect(
      await failing(() => new Response(message("You have exceeded a secondary rate limit"), { status: 403, headers: { "retry-after": "42" } })),
    ).toMatchObject({ kind: "rate_limited", retryAfterMs: 42_000 });
    expect(rateLimitWait(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "100" }, "", 40_000)).toBe(60_000);
    expect(rateLimitWait(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "100" }, "", 200_000)).toBe(1000);
    expect(rateLimitWait(403, {}, "You have exceeded a secondary rate limit", 0)).toBe(60_000);
    expect(rateLimitWait(429, {}, "", 0)).toBe(60_000);
    expect(rateLimitWait(403, { "x-ratelimit-remaining": "9" }, "Resource not accessible by integration", 0)).toBeUndefined();
    expect(rateLimitWait(500, { "retry-after": "5" }, "", 0)).toBeUndefined();
  });

  test("a refused token is minted again by the next call", async () => {
    let refusals = 1;
    const { value, sent } = await run(
      (api) => Effect.all([Effect.flip(api.createComment(repo, 1, "x")), api.createComment(repo, 1, "x")]),
      (request) =>
        request.url.pathname.endsWith("/access_tokens") || refusals-- <= 0 ? undefined : new Response(message("Bad credentials"), { status: 401 }),
    );
    expect(value[0].kind).toBe("unauthorized");
    expect(sent.filter((r) => r.url.pathname.endsWith("/access_tokens"))).toHaveLength(2);
  });

  test("concurrent calls share one token; a failed mint is not remembered", async () => {
    let outages = 1;
    const { sent } = await run(
      (api) =>
        Effect.flip(api.botUserId(repo)).pipe(
          Effect.andThen(Effect.all([1, 2, 3].map((n) => api.createComment(repo, n, "x")), { concurrency: "unbounded" })),
        ),
      (request) => (request.url.pathname.endsWith("/access_tokens") && outages-- > 0 ? new Response("", { status: 503 }) : undefined),
    );
    expect(sent.filter((r) => r.url.pathname.endsWith("/access_tokens"))).toHaveLength(2);
  });

  test("a call that never answers times out", async () => {
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const called = yield* Deferred.make<void>();
        const hanging = HttpClient.make(() => Deferred.succeed(called, undefined).pipe(Effect.andThen(Effect.never)));
        return yield* Effect.gen(function* () {
          const api = yield* GitHubApi;
          const fiber = yield* Effect.forkChild(Effect.flip(api.createComment(repo, 1, "x")));
          yield* Deferred.await(called);
          yield* TestClock.adjust("10 seconds");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(layerGitHubApiOnApp.pipe(Layer.provide(layerGitHubApp(settings())), Layer.provide(Layer.succeed(HttpClient.HttpClient, hanging)))));
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(error).toMatchObject({ kind: "timeout" });
  });
});
