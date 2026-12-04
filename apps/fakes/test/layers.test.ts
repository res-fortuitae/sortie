/** The fakes as layers: in this process, on the test clock, with seeded randomness. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHub, GitHubApi, layerGitHubApiOnApp, layerGitHubApp, layerGitHubOnApp } from "@sortie/github";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import {
  AnthropicFake,
  GitHubFake,
  layerAnthropicFake,
  layerFakeClient,
  layerGitHubFake,
  layerLinearFake,
  layerSlackFake,
  LinearFake,
  makeAgentSessionEvent,
  SCRIPTED_FINAL_TEXT,
  signAgentSessionEvent,
  SlackFake,
} from "../src/index.ts";

const NOW = Date.parse("2026-12-03T10:00:00Z");
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.andThen(TestClock.setTime(NOW), effect).pipe(
    Random.withSeed("fakes"),
    Effect.provide(TestClock.layer()),
    Effect.scoped,
    Effect.runPromise,
  );

const call = (request: HttpClientRequest.HttpClientRequest) =>
  HttpClient.execute(request).pipe(Effect.flatMap((response) => response.json));

const post = (url: string, body: unknown, token: string) =>
  call(HttpClientRequest.post(url).pipe(HttpClientRequest.bearerToken(token), HttpClientRequest.bodyJsonUnsafe(body)));

test("linear: state in a Ref, time from the clock", () =>
  run(
    Effect.gen(function* () {
      const { app, state } = yield* LinearFake;
      yield* Ref.update(state, (current) => ({ ...current, rateLimited: 1 }));
      yield* Effect.gen(function* () {
        const query = "mutation { agentActivityCreate(input: $input) { success } }";
        const variables = { input: { agentSessionId: "s", content: { type: "response", body: "x" } } };
        expect(yield* post("http://linear.test/graphql", { query, variables }, "t")).toMatchObject({ errors: [{}] });
        yield* TestClock.adjust("1 minute");
        expect(yield* post("http://linear.test/graphql", { query, variables }, "t")).toMatchObject({ data: {} });
      }).pipe(Effect.provide(layerFakeClient({ "http://linear.test": app })));
      expect((yield* Ref.get(state)).activities).toMatchObject([{ sessionId: "s", createdAt: "2026-12-03T10:01:00.000Z" }]);
    }).pipe(Effect.provide(layerLinearFake())),
  ));

test("two layers share nothing", () =>
  run(
    Effect.gen(function* () {
      const one = yield* Layer.build(layerSlackFake());
      const two = yield* Layer.build(layerSlackFake());
      yield* Effect.gen(function* () {
        const { app } = yield* SlackFake;
        yield* post("http://slack.test/api/chat.postMessage", { channel: "C1", text: "x" }, "xoxb-1").pipe(
          Effect.provide(layerFakeClient({ "http://slack.test": app })),
        );
      }).pipe(Effect.provide(one));
      const messages = SlackFake.use(({ state }) => Ref.get(state)).pipe(Effect.map((current) => current.messages.length));
      expect(yield* messages.pipe(Effect.provide(one))).toBe(1);
      expect(yield* messages.pipe(Effect.provide(two))).toBe(0);
    }),
  ));

test("anthropic: a scripted stream needs no server", () =>
  run(
    Effect.gen(function* () {
      const { app } = yield* AnthropicFake;
      const response = yield* HttpClient.execute(
        HttpClientRequest.post("http://claude.test/v1/messages").pipe(
          HttpClientRequest.bearerToken("k"),
          HttpClientRequest.bodyJsonUnsafe({
            stream: true,
            tools: [{ name: "Bash" }],
            messages: [{ role: "user", content: [{ type: "tool_result" }] }],
          }),
        ),
      ).pipe(Effect.provide(layerFakeClient({ "http://claude.test": app })));
      const text = yield* response.text;
      const deltas = [...text.matchAll(/"text_delta","text":"([^"]*)"/g)].map((match) => match[1]).join("");
      expect(deltas).toBe(SCRIPTED_FINAL_TEXT);
    }).pipe(
      Effect.provide(layerAnthropicFake()),
      Effect.provide(layerFakeClient({})),
    ),
  ));

test("webhooks are the same for the same clock and seed", async () => {
  const options = { action: "created", sessionId: "s", organizationId: "o" } as const;
  expect((await run(makeAgentSessionEvent(options))).webhookTimestamp).toBe(NOW);
  expect(await run(signAgentSessionEvent("secret", options))).toEqual(await run(signAgentSessionEvent("secret", options)));
});

describe("github", () => {
  test("the real clients, in process: tokens expire on the test clock", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const dataDir = mkdtempSync(join(tmpdir(), "fake-github-layer-"));
    const origin = "http://github.test";
    const settings = {
      appId: "1",
      appSlug: "fake-app",
      privateKey: Redacted.make(`-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`),
      clientId: "c",
      clientSecret: Redacted.make("s"),
      apiUrl: origin,
      webUrl: origin,
      gitUrl: origin,
    };
    await run(
      Effect.gen(function* () {
        const { app, state } = yield* GitHubFake;
        const clients = Layer.mergeAll(layerGitHubOnApp, layerGitHubApiOnApp).pipe(
          Layer.provide(layerGitHubApp(settings)),
          Layer.provide(layerFakeClient({ [origin]: app })),
        );
        yield* Effect.gen(function* () {
          const github = yield* GitHub;
          const api = yield* GitHubApi;
          const first = yield* github.installationToken({ owner: "acme", name: "sample" });
          expect(first.expiresAt).toBe(NOW + 3_600_000);
          const { installations, repositoryIds } = yield* Ref.get(state);
          const repo = {
            installationId: installations.get("acme") ?? 0,
            repositoryId: repositoryIds.get("acme/sample") ?? 0,
            owner: "acme",
            name: "sample",
          };
          const comment = yield* api.createComment(repo, 1, "hi");
          expect(comment.url).toStartWith(`${origin}/acme/sample/issues/1`);
          yield* TestClock.adjust("61 minutes");
          const stale = yield* Effect.flip(github.findOpenPullRequest(first.token, { owner: "acme", name: "sample", head: "x" }));
          expect(stale.kind).toBe("unauthorized");
          yield* api.createComment(repo, 1, "still here");
          yield* Ref.update(state, (current) => ({ ...current, rateLimited: 1 }));
          expect(yield* Effect.flip(api.createComment(repo, 1, "x"))).toMatchObject({ kind: "rate_limited", retryAfterMs: 1000 });
        }).pipe(Effect.provide(clients));
        expect((yield* Ref.get(state)).comments.map(({ body }) => body)).toEqual(["hi", "still here"]);
      }).pipe(
        Effect.provide(layerGitHubFake({ dataDir })),
        Effect.ensuring(Effect.sync(() => rmSync(dataDir, { recursive: true, force: true }))),
      ),
    );
  });
});
