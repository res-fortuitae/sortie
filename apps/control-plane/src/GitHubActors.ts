/** What the session engine needs of GitHub and of the tenant's credentials. */
import { DurableStore, PullRequestFailed, type PullRequestRef, PullRequests, sessionKey } from "@sortie/core";
import { GitHub, type GitHubError } from "@sortie/github";
import { gitIdentity, GitIdentities, ModelKeys, RepositoryBranches, RepositoryLookupFailed } from "@sortie/session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { EncryptionKey, GitHubAppName, PublicOrigin } from "./Config.ts";
import { settingsUrl } from "./Links.ts";
import { Tenants } from "./Rpc.ts";
import { githubUserToken } from "./Tokens.ts";

export const layerRepositoryBranches: Layer.Layer<RepositoryBranches, never, GitHub> = Layer.effect(
  RepositoryBranches,
  Effect.map(GitHub, (github) => RepositoryBranches.of({
    defaultBranch: (repo) => github.defaultBranch(repo).pipe(
      Effect.timeout("10 seconds"),
      Effect.mapError(() => new RepositoryLookupFailed({ message: "Repository metadata is unavailable." })),
    ),
  })),
);

/** Opens as the requester when they linked GitHub, else (or when that fails) as the app. */
export const layerPullRequests: Layer.Layer<PullRequests, never, GitHub | Tenants> = Layer.effect(
  PullRequests,
  Effect.gen(function* () {
    const github = yield* GitHub;
    const services = yield* Effect.context<GitHub | Tenants>();
    return PullRequests.of({
      ensure: (options) => {
        const repo = { owner: options.repo.owner, name: options.repo.name };
        const openOrCreate = (token: string): Effect.Effect<PullRequestRef, GitHubError> =>
          Effect.gen(function* () {
            const existing = yield* github.findOpenPullRequest(token, { ...repo, head: options.branch });
            const pull = Option.isSome(existing)
              ? existing.value
              : yield* github.createPullRequest(token, {
                  ...repo,
                  head: options.branch,
                  base: options.repo.baseBranch,
                  title: options.title,
                  body: options.body,
                  draft: options.draft,
                });
            // GitHub's own answer: whether it is a draft, and whether this call opened it.
            return {
              number: pull.number,
              url: pull.url,
              ...(pull.draft === undefined ? {} : { draft: pull.draft }),
              origin: Option.isSome(existing) || pull.created !== true ? "existing" : "created",
            } satisfies PullRequestRef;
          });
        const asApp = github.installationToken(repo).pipe(
          Effect.flatMap(({ token }) => openOrCreate(token)),
          // A refused token was forgotten: this mints another.
          Effect.retry({ times: 1, while: (error) => error.kind === "unauthorized" }),
        );
        return Effect.gen(function* () {
          const user = yield* githubUserToken(options, options.requesterId).pipe(Effect.provide(services));
          return yield* user === undefined
            ? asApp
            : openOrCreate(user).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("PR as user failed; retrying as the app", error).pipe(Effect.andThen(asApp)),
                ),
              );
        }).pipe(
          Effect.mapError(
            (error) =>
              new PullRequestFailed({
                message: error.message.slice(0, 300),
                retryable: error.retryable,
                ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
              }),
          ),
        );
      },
    });
  }),
);

export const layerGitIdentities: Layer.Layer<GitIdentities, never, GitHub | GitHubAppName | Tenants> = Layer.effect(
  GitIdentities,
  Effect.gen(function* () {
    const github = yield* GitHub;
    const tenants = yield* Tenants;
    const { slug } = yield* GitHubAppName;
    const fallback = { name: `${slug}[bot]`, email: `${slug}[bot]@users.noreply.github.com` };
    return GitIdentities.of({
      resolve: ({ source, tenantId, requester }, repo) =>
        Effect.gen(function* () {
          const link = yield* tenants
            .get(source, tenantId)
            .getGitHub(requester.id)
            .pipe(
              Effect.timeout("10 seconds"),
              Effect.catch((error) => Effect.logWarning("linked GitHub user unavailable", error).pipe(Effect.as(null))),
            );
          const bot =
            link === null
              ? yield* github.botIdentity({ owner: repo.owner, name: repo.name }).pipe(
                  Effect.timeout("10 seconds"),
                  Effect.catch((error) =>
                    Effect.logWarning("botIdentity failed; using the app slug", error).pipe(Effect.as(fallback)),
                  ),
                )
              : fallback;
          return gitIdentity({ linked: link?.identity ?? null, bot, requester });
        }),
    });
  }),
);

export const layerModelKeys: Layer.Layer<ModelKeys, never, EncryptionKey | PublicOrigin | Tenants> = Layer.effect(
  ModelKeys,
  Effect.gen(function* () {
    const tenants = yield* Tenants;
    const { key } = yield* EncryptionKey;
    const origin = yield* PublicOrigin;
    return ModelKeys.of({
      available: ({ source, tenantId, requester }) =>
        tenants
          .get(source, tenantId)
          .resolveModelKey(requester.id)
          .pipe(
            Effect.map((found) => found !== null),
            Effect.mapError((error) =>
              error._tag === "StoreError"
                ? error
                : new DurableStore.StoreError({ operation: "get", key: "model key", message: error._tag }),
            ),
          ),
      settingsUrl: (actor, arrivedOn) =>
        settingsUrl(Redacted.value(key), origin.resolve(arrivedOn), {
          source: actor.source,
          tenantId: actor.tenantId,
          userId: actor.requester.id,
          // Adding the key there resumes the session that waits for it.
          sessionKey: sessionKey(actor),
        }),
    });
  }),
);
