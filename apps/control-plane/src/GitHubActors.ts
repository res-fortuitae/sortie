/** What the session engine needs of GitHub and of the tenant's credentials. */
import { PullRequestFailed, type PullRequestRef, PullRequests } from "@sortie/core";
import { GitHub, type GitHubError } from "@sortie/github";
import { type Actor, gitIdentity, GitIdentities, ModelKeys } from "@sortie/session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { settingsUrl, trimOrigin } from "./Links.ts";
import { githubUserToken, type TenantLookup } from "./Tokens.ts";

/** Opens as the requester when they linked GitHub, else (or when that fails) as the app. */
export const layerPullRequests = (tenants: TenantLookup): Layer.Layer<PullRequests, never, GitHub> =>
  Layer.effect(
    PullRequests,
    Effect.gen(function* () {
      const github = yield* GitHub;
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
              return { number: pull.number, url: pull.url };
            });
          const asApp = github.installationToken(repo).pipe(Effect.flatMap(({ token }) => openOrCreate(token)));
          return Effect.gen(function* () {
            const user = yield* githubUserToken(tenants(options.source, options.tenantId), github, options.requesterId);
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
                  retryable: error.status === undefined || error.status === 429 || error.status >= 500,
                }),
            ),
          );
        },
      });
    }),
  );

export const layerGitIdentities = (tenants: TenantLookup, appSlug: string): Layer.Layer<GitIdentities, never, GitHub> =>
  Layer.effect(
    GitIdentities,
    Effect.gen(function* () {
      const github = yield* GitHub;
      const fallback = { name: `${appSlug}[bot]`, email: `${appSlug}[bot]@users.noreply.github.com` };
      return GitIdentities.of({
        resolve: ({ source, tenantId, requester }, repo) =>
          Effect.gen(function* () {
            const link = yield* tenants(source, tenantId)
              .getGitHub(requester.id)
              .pipe(
                Effect.timeout("10 seconds"),
                Effect.catchCause((cause) => Effect.logWarning("linked GitHub user unavailable", cause).pipe(Effect.as(null))),
              );
            const bot =
              link === null
                ? yield* github.botIdentity({ owner: repo.owner, name: repo.name }).pipe(
                    Effect.timeout("10 seconds"),
                    Effect.catchCause((cause) =>
                      Effect.logWarning("botIdentity failed; using the app slug", cause).pipe(Effect.as(fallback)),
                    ),
                  )
                : fallback;
            return gitIdentity({ linked: link?.identity ?? null, bot, requester });
          }),
      });
    }),
  );

export const layerModelKeys = (
  tenants: TenantLookup,
  encryptionKey: Redacted.Redacted<string>,
  publicUrl: Option.Option<string>,
): Layer.Layer<ModelKeys> =>
  Layer.succeed(ModelKeys, {
    available: ({ source, tenantId, requester }: Actor) =>
      tenants(source, tenantId)
        .resolveModelKey(requester.id)
        .pipe(Effect.map((key) => key !== null)),
    settingsUrl: ({ source, tenantId, requester }, origin) =>
      settingsUrl(Redacted.value(encryptionKey), trimOrigin(Option.getOrElse(publicUrl, () => origin)), {
        source,
        tenantId,
        userId: requester.id,
      }),
  });
