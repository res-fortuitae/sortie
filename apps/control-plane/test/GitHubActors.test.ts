import { PullRequests, sessionKey } from "@sortie/core";
import { GitHubError, type GitHubErrorKind, type GitHub } from "@sortie/github";
import { GitIdentities, ModelKeys } from "@sortie/session";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { GitHubAppName, layerPublicOrigin } from "../src/Config.ts";
import { layerGitIdentities, layerModelKeys, layerPullRequests } from "../src/GitHubActors.ts";
import * as Links from "../src/Links.ts";
import { ObjectUnreachable, Tenants } from "../src/Rpc.ts";
import { ENCRYPTION_KEY, layerGitHubOf, layerKey, layerTenantsMemory } from "./Harness.ts";

const failed = (kind: GitHubErrorKind, status?: number) =>
  new GitHubError({ operation: "x", kind, message: kind, ...(status === undefined ? {} : { status }) });

const options = {
  repo: { owner: "acme", name: "app", baseBranch: "main" },
  branch: "agent/1",
  title: "T",
  body: "B",
  draft: false,
  source: "linear",
  tenantId: "t1",
  requesterId: "u1",
};
const actor = { source: "linear", tenantId: "t1", externalSessionId: "s1", requester: { id: "u1" } };

const linkUser = Effect.flatMap(Tenants, (tenants) =>
  tenants.get("linear", "t1").saveGitHub("u1", {
    grant: { accessToken: "ghu_user" },
    identity: { id: 7, login: "octo", noreplyEmail: "7+octo@users.noreply.github.com" },
  }),
);

const run = <A, E, R>(effect: Effect.Effect<A, E, R | Tenants>, layer: Layer.Layer<R, never, Tenants>) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(Layer.provideMerge(layer, layerTenantsMemory)), Effect.provide(TestClock.layer())),
  );

const pullRequests = (overrides: Partial<GitHub["Service"]>) =>
  layerPullRequests.pipe(Layer.provide(layerGitHubOf({ findOpenPullRequest: () => Effect.succeedNone, ...overrides })));
const ensure = Effect.flatMap(PullRequests, (service) => service.ensure(options));

describe("pull requests", () => {
  test("as the linked user, or as the app when nobody is linked", async () => {
    const tokens = Ref.makeUnsafe<ReadonlyArray<string>>([]);
    const layer = pullRequests({
      createPullRequest: (token) => Ref.update(tokens, (all) => [...all, token]).pipe(Effect.as({ number: 1, url: "u", draft: false, created: true })),
    });
    expect(await run(ensure, layer)).toEqual({ number: 1, url: "u", draft: false, origin: "created" });
    await run(Effect.andThen(linkUser, ensure), layer);
    expect(await Effect.runPromise(Ref.get(tokens))).toEqual(["ghs_app", "ghu_user"]);
  });

  test("as the app when the user's attempt fails", async () => {
    const layer = pullRequests({
      createPullRequest: (token) =>
        token === "ghu_user" ? Effect.fail(failed("forbidden", 403)) : Effect.succeed({ number: 2, url: "app", created: true }),
    });
    expect(await run(Effect.andThen(linkUser, ensure), layer)).toEqual({ number: 2, url: "app", origin: "created" });
  });

  test("the one that is open already", async () => {
    // An existing pull request stays what GitHub says it is (not a draft here), and is never reported as opened.
    const layer = pullRequests({ findOpenPullRequest: () => Effect.succeedSome({ number: 3, url: "open", draft: false }) });
    expect(await run(ensure, layer)).toEqual({ number: 3, url: "open", draft: false, origin: "existing" });
  });

  test("a refused app token is replaced once", async () => {
    const attempt = async (refusals: number) => {
      const tokens = Ref.makeUnsafe<ReadonlyArray<string>>([]);
      const minted = Ref.makeUnsafe(0);
      const layer = pullRequests({
        installationToken: () => Effect.map(Ref.updateAndGet(minted, (n) => n + 1), (n) => ({ token: `ghs_${n}`, expiresAt: 0 })),
        createPullRequest: (token) =>
          Ref.updateAndGet(tokens, (all) => [...all, token]).pipe(
            Effect.flatMap((all) =>
              all.length <= refusals ? Effect.fail(failed("unauthorized", 401)) : Effect.succeed({ number: 4, url: "u" }),
            ),
          ),
      });
      return [(await run(Effect.result(ensure), layer))._tag, await Effect.runPromise(Ref.get(tokens))];
    };
    expect(await attempt(1)).toEqual(["Success", ["ghs_1", "ghs_2"]]);
    expect(await attempt(2)).toEqual(["Failure", ["ghs_1", "ghs_2"]]);
  });

  test("a rate limit says how long to wait", async () => {
    const limited = new GitHubError({ operation: "x", kind: "rate_limited", message: "slow", status: 403, retryAfterMs: 90_000 });
    const layer = pullRequests({ createPullRequest: () => Effect.fail(limited) });
    expect(await run(Effect.flip(ensure), layer)).toMatchObject({ retryable: true, retryAfterMs: 90_000 });
  });

  test("a rate limit is tried again, a missing permission is not; the status says neither", async () => {
    const retryable = (error: GitHubError) =>
      run(Effect.flip(ensure), pullRequests({ createPullRequest: () => Effect.fail(error) })).then((e) => e.retryable);
    expect(await retryable(failed("rate_limited", 403))).toBe(true);
    expect(await retryable(failed("forbidden", 403))).toBe(false);
    expect(await retryable(failed("invalid", 422))).toBe(false);
    expect(await retryable(failed("server", 502))).toBe(true);
    expect(await retryable(failed("timeout"))).toBe(true);
  });
});

describe("git identities", () => {
  const layer = (overrides: Partial<GitHub["Service"]>) =>
    layerGitIdentities.pipe(
      Layer.provide(Layer.mergeAll(layerGitHubOf(overrides), Layer.succeed(GitHubAppName, { slug: "sortie" }))),
    );
  const resolve = Effect.flatMap(GitIdentities, (service) => service.resolve(actor, options.repo));
  const bot = { name: "sortie[bot]", email: "9+sortie[bot]@users.noreply.github.com" };

  test("the linked user; else the bot; else the app's name", async () => {
    const known = layer({ botIdentity: () => Effect.succeed(bot) });
    expect(await run(Effect.andThen(linkUser, resolve), known)).toMatchObject({ authorName: "octo" });
    expect(await run(resolve, known)).toMatchObject({ authorName: bot.name, authorEmail: bot.email });
    const unknown = layer({ botIdentity: () => Effect.fail(failed("server")) });
    expect(await run(resolve, unknown)).toMatchObject({ authorEmail: "sortie[bot]@users.noreply.github.com" });
  });

  test("a tenant that cannot be reached is no linked user", () => {
    return run(
      Effect.gen(function* () {
        const tenants = yield* Tenants;
        const identities = yield* GitIdentities.pipe(
          Effect.provide(
            layer({ botIdentity: () => Effect.succeed(bot) }).pipe(
              Layer.provide(
                Layer.succeed(Tenants, {
                  get: (source, tenantId) => ({
                    ...tenants.get(source, tenantId),
                    getGitHub: () => Effect.fail(new ObjectUnreachable({ object: "tenant", method: "getGitHub" })),
                  }),
                }),
              ),
            ),
          ),
        );
        expect(yield* identities.resolve(actor, options.repo)).toMatchObject({ authorName: bot.name });
      }),
      Layer.empty,
    );
  });
});

describe("model keys", () => {
  const layer = layerModelKeys.pipe(Layer.provide(Layer.mergeAll(layerKey, layerPublicOrigin(Option.some("https://public.test/")))));

  test("the link carries the session that waits for the key", () =>
    run(
      Effect.gen(function* () {
        const keys = yield* ModelKeys;
        expect(yield* keys.available(actor)).toBe(false);
        yield* (yield* Tenants).get("linear", "t1").setUserModelKey("u1", "sk-ant-api03-x");
        expect(yield* keys.available(actor)).toBe(true);
        expect(yield* keys.available({ ...actor, requester: { id: "u2" } })).toBe(false);
        const url = new URL(yield* keys.settingsUrl(actor, "https://arrived.test"));
        expect(url.origin).toBe("https://public.test");
        const claims = yield* Links.verifyUser(Redacted.value(ENCRYPTION_KEY), url.searchParams.get("t") ?? "", "settings");
        expect(claims).toMatchObject({ userId: "u1", sessionKey: sessionKey(actor) });
      }),
      layer,
    ));
});
