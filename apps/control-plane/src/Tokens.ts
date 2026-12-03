/**
 * OAuth token freshness for tenant (app install) and user (GitHub) grants.
 *
 * Grants live sealed in the TenantDO. A caller that finds a grant expiring
 * within `REFRESH_MARGIN_MS` takes a short refresh lease on the TenantDO,
 * refreshes, saves, and releases the lease; concurrent callers that lose the
 * lease wait for the winner's saved grant. Refresh tokens are single-use, so
 * this serialization is what keeps two Durable Objects from burning the same
 * token.
 */
import { IntegrationError, tenantKey, TenantTokens } from "@sortie/core";
import type { OAuthGrant } from "@sortie/core";
import { GitHub, type GitHubError } from "@sortie/github";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { InstallFlows } from "./InstallFlows.ts";
import { type CallError, type TenantRpc, Tenants } from "./Rpc.ts";

export const REFRESH_MARGIN_MS = 5 * 60 * 1000;
export const REFRESH_LEASE_MS = 30 * 1000;
const LEASE_POLL_MS = 250;
const LEASE_POLL_TIMES = 40;

/** Pure: does `grant` need refreshing at `now`? */
export const needsRefresh = (grant: OAuthGrant, now: number, marginMs: number = REFRESH_MARGIN_MS): boolean =>
  grant.expiresAt !== undefined && grant.expiresAt - now <= marginMs;

/** Pure: is `grant` still usable (not yet expired) at `now`? */
export const isUsable = (grant: OAuthGrant, now: number): boolean =>
  grant.expiresAt === undefined || grant.expiresAt > now;

export interface FreshTokenOptions<E> {
  readonly tenant: Pick<TenantRpc, "beginRefresh" | "endRefresh">;
  /** Lease subject, e.g. `install` or `github:<userId>`. */
  readonly subject: string;
  readonly read: Effect.Effect<OAuthGrant | null, CallError>;
  readonly refresh: (refreshToken: string) => Effect.Effect<OAuthGrant, E>;
  readonly save: (grant: OAuthGrant) => Effect.Effect<void, CallError>;
  readonly missing: () => E;
}

/**
 * Read a grant, refreshing it under the tenant's lease when it is about to
 * expire. Returns a currently valid access token.
 */
export const freshAccessToken = <E>(options: FreshTokenOptions<E>): Effect.Effect<string, E | CallError> =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < LEASE_POLL_TIMES; attempt++) {
      const grant = yield* options.read;
      if (!grant) return yield* Effect.fail(options.missing());
      const now = yield* Clock.currentTimeMillis;
      if (!needsRefresh(grant, now) || !grant.refreshToken) {
        if (isUsable(grant, now)) return grant.accessToken;
        return yield* Effect.fail(options.missing());
      }
      const won = yield* options.tenant.beginRefresh(options.subject, REFRESH_LEASE_MS);
      if (won) {
        const refreshToken = grant.refreshToken;
        return yield* Effect.gen(function* () {
          const next = yield* options.refresh(refreshToken);
          // Some providers omit the refresh token when it is unchanged.
          const merged: OAuthGrant = next.refreshToken ? next : { ...next, refreshToken };
          yield* options.save(merged);
          return merged.accessToken;
        }).pipe(
          // Unreleased, it lapses.
          Effect.ensuring(Effect.ignore(options.tenant.endRefresh(options.subject))),
        );
      }
      // Someone else is refreshing; a still-valid token is good enough.
      if (isUsable(grant, now + 30_000)) return grant.accessToken;
      yield* Effect.sleep(LEASE_POLL_MS);
    }
    return yield* Effect.fail(options.missing());
  });

/** `TenantTokens` from the tenants' stored installs, refreshed through their app. */
export const layerTenantTokens: Layer.Layer<TenantTokens, never, InstallFlows | Tenants> = Layer.effect(
  TenantTokens,
  Effect.gen(function* () {
    const tenants = yield* Tenants;
    const installs = yield* InstallFlows;
    return TenantTokens.of({
      accessToken: (source, tenantId) => {
        const tenant = tenants.get(source, tenantId);
        const fail = (message: string, retryable?: boolean) =>
          new IntegrationError({ integration: source, message, ...(retryable === undefined ? {} : { retryable }) });
        return freshAccessToken<IntegrationError>({
          tenant,
          subject: "install",
          read: tenant.getInstall().pipe(Effect.map((install) => install?.grant ?? null)),
          refresh: (refreshToken) =>
            installs.get(source)?.refresh(refreshToken) ??
            Effect.fail(fail(`integration ${source} cannot refresh tokens`)),
          save: (grant) => tenant.saveInstallGrant(grant),
          missing: () => fail(`no valid app install for tenant ${tenantKey(source, tenantId)}`),
        }).pipe(
          Effect.mapError((error) =>
            error._tag === "IntegrationError" ? error : fail(`the install could not be read (${error._tag})`, true),
          ),
        );
      },
    });
  }),
);

export class GitHubUserNotLinked extends Data.TaggedError("GitHubUserNotLinked")<{ readonly userId: string }> {}

/**
 * A valid user-to-server GitHub token for `userId`, or `undefined` when the
 * user never linked GitHub (or the link cannot be used now).
 */
export const githubUserToken = (
  { source, tenantId }: { readonly source: string; readonly tenantId: string },
  userId: string,
): Effect.Effect<string | undefined, never, GitHub | Tenants> =>
  Effect.gen(function* () {
    const github = yield* GitHub;
    const tenant = (yield* Tenants).get(source, tenantId);
    return yield* freshAccessToken<GitHubUserNotLinked | GitHubError>({
      tenant,
      subject: `github:${userId}`,
      read: tenant.getGitHub(userId).pipe(Effect.map((link) => link?.grant ?? null)),
      refresh: (refreshToken) => github.refreshUserToken(refreshToken),
      save: (grant) => tenant.saveGitHubGrant(userId, grant),
      missing: () => new GitHubUserNotLinked({ userId }),
    });
  }).pipe(
    // Not linked is the normal bot path (hit on every git request): no noise.
    Effect.catchTag("GitHubUserNotLinked", () =>
      Effect.logDebug(`GitHub not linked for ${userId}; using the app`).pipe(Effect.as(undefined)),
    ),
    Effect.catch((error) =>
      Effect.logWarning(`GitHub user token unavailable for ${userId}`, error).pipe(Effect.as(undefined)),
    ),
  );
