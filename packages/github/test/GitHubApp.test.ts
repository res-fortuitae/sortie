import { beforeAll, describe, expect, test } from "bun:test";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import {
  GitHub,
  GitHubApi,
  GitHubApp,
  GitHubAppConfig,
  type GitHubSettings,
  layerGitHubApiOnApp,
  layerGitHubApp,
  layerGitHubOnApp,
} from "../src/index.ts";

const NOW = Date.parse("2026-12-03T10:00:00Z");
const repo = { owner: "acme", name: "sample" };
const installed = { ...repo, installationId: 777, repositoryId: 5 };

let privateKey: string;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
});

const settings = (): GitHubSettings => ({
  appId: "1",
  appSlug: "sortie-agent",
  privateKey: Redacted.make(privateKey),
  clientId: "c",
  clientSecret: Redacted.make("s"),
  apiUrl: "https://api.test",
  webUrl: "https://web.test",
  gitUrl: "https://git.test",
});

type Answer = (request: HttpClientRequest.HttpClientRequest, url: URL, bearer: string) => Effect.Effect<Response> | undefined;

interface Trace {
  /** Permissions of every minted token. */
  readonly mints: Ref.Ref<ReadonlyArray<string>>;
}

const run = <A, E>(
  answer: Answer,
  use: (trace: Trace) => Effect.Effect<A, E, GitHub | GitHubApi | GitHubApp>,
): Promise<A> =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const mints = yield* Ref.make<ReadonlyArray<string>>([]);
    const client = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const bearer = (request.headers["authorization"] ?? "").replace("Bearer ", "");
        const own = answer(request, url, bearer);
        if (own !== undefined) return yield* own;
        if (url.pathname.endsWith("/installation")) return Response.json({ id: 777 });
        if (url.pathname.endsWith("/access_tokens")) {
          const body = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          const count = yield* Ref.updateAndGet(mints, (all) => [...all, body]);
          return Response.json({ token: `ghs_${count.length}`, expires_at: new Date(NOW + 3_600_000).toISOString() }, { status: 201 });
        }
        return Response.json([]);
      }).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
    );
    const layer = Layer.mergeAll(layerGitHubOnApp, layerGitHubApiOnApp).pipe(
      Layer.provideMerge(layerGitHubApp(settings())),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    );
    return yield* use({ mints }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

const json = (status: number, message: string, headers: Record<string, string> = {}) =>
  Effect.sync(() => Response.json({ message }, { status, headers }));

const create = { ...repo, head: "h", base: "main", title: "t", body: "", draft: false };

describe("why a call failed", () => {
  const failing = (response: Effect.Effect<Response>) =>
    run(
      (_request, url) => (url.pathname.endsWith("/pulls") ? response : undefined),
      () => GitHub.use((github) => Effect.flip(github.createPullRequest("ghu_user", create))),
    );

  test("a 403 that is a rate limit may be retried, after the wait", async () => {
    const primary = await failing(
      json(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 90) }),
    );
    expect(primary).toMatchObject({ _tag: "GitHubError", kind: "rate_limited", status: 403, retryAfterMs: 90_000 });
    expect(primary.retryable).toBe(true);
    const secondary = await failing(json(403, "You have exceeded a secondary rate limit"));
    expect([secondary.retryable, secondary.retryAfterMs]).toEqual([true, 60_000]);
    expect((await failing(json(429, "slow down", { "retry-after": "7" }))).retryAfterMs).toBe(7_000);
  });

  test("a 403 that is a permission may not", async () => {
    const error = await failing(json(403, "Resource not accessible by integration"));
    expect([error.kind, error.retryable]).toEqual(["forbidden", false]);
  });

  test("status → kind and retryable", async () => {
    const of = async (status: number) => {
      const { kind, retryable } = await failing(json(status, "x"));
      return [kind, retryable];
    };
    expect(await of(401)).toEqual(["unauthorized", false]);
    expect(await of(404)).toEqual(["not_found", false]);
    expect(await of(422)).toEqual(["invalid", false]);
    expect(await of(502)).toEqual(["server", true]);
    expect((await failing(Effect.succeed(new Response("not json", { status: 201 })))).kind).toBe("unexpected_response");
  });

  test("a pull request call that never answers times out", async () => {
    const error = await run(
      (_request, url) => (url.pathname.endsWith("/pulls") ? Effect.never : undefined),
      () =>
        Effect.gen(function* () {
          const github = yield* GitHub;
          const fiber = yield* Effect.forkChild(Effect.flip(github.createPullRequest("t", create)));
          yield* TestClock.adjust("10 seconds");
          return yield* Fiber.join(fiber);
        }),
    );
    expect([error.kind, error.retryable]).toEqual(["timeout", true]);
  });
});

describe("tokens", () => {
  test("one is kept per repository and permissions", () =>
    run(
      (_request, url) => (url.pathname.includes("/comments") ? Effect.succeed(Response.json([])) : undefined),
      ({ mints }) =>
        Effect.gen(function* () {
          const github = yield* GitHub;
          const api = yield* GitHubApi;
          const tokens = yield* Effect.all([1, 2, 3].map(() => github.installationToken(repo)));
          expect(new Set(tokens.map(({ token }) => token)).size).toBe(1);
          yield* api.listComments(installed, 1, { page: 1 });
          yield* api.listComments(installed, 2, { page: 1 });
          yield* github.installationToken({ ...repo, name: "other" });
          expect((yield* Ref.get(mints)).map((body) => JSON.parse(body))).toEqual([
            { repositories: ["sample"], permissions: { contents: "write", pull_requests: "write" } },
            { repository_ids: [5], permissions: { issues: "write", pull_requests: "write", checks: "write" } },
            { repositories: ["other"], permissions: { contents: "write", pull_requests: "write" } },
          ]);
        }),
    ));

  test("one is minted again five minutes before it expires", () =>
    run(
      () => undefined,
      ({ mints }) =>
        Effect.gen(function* () {
          const github = yield* GitHub;
          yield* github.installationToken(repo);
          yield* TestClock.adjust("54 minutes");
          yield* github.installationToken(repo);
          expect(yield* Ref.get(mints)).toHaveLength(1);
          yield* TestClock.adjust("1 minute");
          yield* github.installationToken(repo);
          expect(yield* Ref.get(mints)).toHaveLength(2);
        }),
    ));

  test("one GitHub refuses is forgotten, whichever client used it; a person's refusal forgets nothing", () =>
    run(
      (_request, url, bearer) => (url.pathname.endsWith("/pulls") && bearer !== "ghs_2" ? json(401, "Bad credentials") : undefined),
      ({ mints }) =>
        Effect.gen(function* () {
          const github = yield* GitHub;
          const find = (token: string) => github.findOpenPullRequest(token, { ...repo, head: "h" });
          const first = yield* github.installationToken(repo);
          expect((yield* Effect.flip(find("ghu_user"))).kind).toBe("unauthorized");
          expect((yield* github.installationToken(repo)).token).toBe(first.token);
          expect((yield* Effect.flip(find(first.token))).kind).toBe("unauthorized");
          const second = yield* github.installationToken(repo);
          expect(second.token).toBe("ghs_2");
          yield* find(second.token);
          // A late refusal of the old one does not discard the new one.
          yield* (yield* GitHubApp).rejected(first.token);
          expect((yield* github.installationToken(repo)).token).toBe("ghs_2");
          expect(yield* Ref.get(mints)).toHaveLength(2);
        }),
    ));

  test("a caller waits for nobody else's mint, and a failed one is not remembered", () => {
    let calls = 0;
    const asked = Deferred.makeUnsafe<void>();
    return run(
      (_request, url) => {
        if (!url.pathname.endsWith("/installation")) return undefined;
        calls += 1;
        // Of a request that was broken off: it never comes back.
        if (calls === 1) return Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never));
        return calls === 2 ? json(503, "no") : undefined;
      },
      ({ mints }) =>
        Effect.gen(function* () {
          const github = yield* GitHub;
          yield* Effect.forkChild(github.installationToken(repo), { startImmediately: true });
          yield* Deferred.await(asked);
          expect((yield* Effect.flip(github.installationToken(repo))).kind).toBe("server");
          yield* github.installationToken(repo);
          yield* github.installationToken(repo);
          expect(yield* Ref.get(mints)).toHaveLength(1);
        }),
    );
  });

  test("a bounded number is kept", () =>
    run(
      () => undefined,
      ({ mints }) =>
        Effect.gen(function* () {
          const github = yield* GitHub;
          const named = (n: number) => github.installationToken({ ...repo, name: `r${n}` });
          yield* Effect.forEach(Array.from({ length: 201 }, (_, n) => n), named);
          yield* named(200);
          expect(yield* Ref.get(mints)).toHaveLength(201);
          yield* named(0);
          expect(yield* Ref.get(mints)).toHaveLength(202);
        }),
    ));
});

test("settings", async () => {
  const load = (env: Record<string, string>) =>
    Effect.runPromise(Effect.result(GitHubAppConfig.parse(ConfigProvider.fromUnknown(env))));
  const env = {
    GITHUB_APP_ID: "1",
    GITHUB_APP_SLUG: "s",
    GITHUB_APP_PRIVATE_KEY: "pem",
    GITHUB_CLIENT_ID: "c",
    GITHUB_CLIENT_SECRET: "x",
    GITHUB_API_URL: "",
  };
  const loaded = await load(env);
  expect(loaded).toMatchObject({ _tag: "Success", success: { appId: "1", apiUrl: "https://api.github.com" } });
  expect((await load({ ...env, GITHUB_APP_ID: "" }))._tag).toBe("Failure");
});
