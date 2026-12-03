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
import type { InstallFlow, OAuthGrant } from "@sortie/core";
import type { GitHub, GitHubError } from "@sortie/github";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { TenantRpc } from "./Rpc.ts";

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
  readonly tenant: TenantRpc;
  /** Lease subject, e.g. `install` or `github:<userId>`. */
  readonly subject: string;
  readonly read: Effect.Effect<OAuthGrant | null>;
  readonly refresh: (refreshToken: string) => Effect.Effect<OAuthGrant, E>;
  readonly save: (grant: OAuthGrant) => Effect.Effect<void>;
  readonly missing: () => E;
}

/**
 * Read a grant, refreshing it under the tenant's lease when it is about to
 * expire. Returns a currently valid access token.
 */
export const freshAccessToken = <E>(options: FreshTokenOptions<E>): Effect.Effect<string, E> =>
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
        }).pipe(Effect.ensuring(options.tenant.endRefresh(options.subject)));
      }
      // Someone else is refreshing; a still-valid token is good enough.
      if (isUsable(grant, now + 30_000)) return grant.accessToken;
      yield* Effect.sleep(LEASE_POLL_MS);
    }
    return yield* Effect.fail(options.missing());
  });

/** How a caller reaches a tenant's Durable Object. */
export type TenantLookup = (source: string, tenantId: string) => TenantRpc;

/**
 * `TenantTokens` backed by the TenantDO. `installFor` is resolved lazily
 * because integrations themselves depend on `TenantTokens`.
 */
export const makeTenantTokens = (
  tenants: TenantLookup,
  installFor: (source: string) => InstallFlow | undefined,
): TenantTokens["Service"] => ({
  accessToken: (source, tenantId) => {
    const tenant = tenants(source, tenantId);
    const fail = (message: string) => new IntegrationError({ integration: source, message });
    return freshAccessToken<IntegrationError>({
      tenant,
      subject: "install",
      read: tenant.getInstall().pipe(Effect.map((install) => install?.grant ?? null)),
      refresh: (refreshToken) => {
        const install = installFor(source);
        return install
          ? install.refresh(refreshToken)
          : Effect.fail(fail(`integration ${source} cannot refresh tokens`));
      },
      save: (grant) => tenant.saveInstallGrant(grant),
      missing: () => fail(`no valid app install for tenant ${tenantKey(source, tenantId)}`),
    });
  },
});

export const layerTenantTokens = (
  tenants: TenantLookup,
  installFor: (source: string) => InstallFlow | undefined,
): Layer.Layer<TenantTokens> => Layer.succeed(TenantTokens, makeTenantTokens(tenants, installFor));

export class GitHubUserNotLinked extends Data.TaggedError("GitHubUserNotLinked")<{ readonly userId: string }> {}

/**
 * A valid user-to-server GitHub token for `userId`, or `undefined` when the
 * user never linked GitHub (or the link can no longer be refreshed).
 */
export const githubUserToken = (
  tenant: TenantRpc,
  github: GitHub["Service"],
  userId: string,
): Effect.Effect<string | undefined> =>
  freshAccessToken<GitHubUserNotLinked | GitHubError>({
    tenant,
    subject: `github:${userId}`,
    read: tenant.getGitHub(userId).pipe(Effect.map((link) => link?.grant ?? null)),
    refresh: (refreshToken) => github.refreshUserToken(refreshToken),
    save: (grant) => tenant.saveGitHubGrant(userId, grant),
    missing: () => new GitHubUserNotLinked({ userId }),
  }).pipe(
    Effect.map((token): string | undefined => token),
    // Not linked is the normal bot path (hit on every git request): no noise.
    Effect.catchTag("GitHubUserNotLinked", () =>
      Effect.logDebug(`GitHub not linked for ${userId}; using the app`).pipe(Effect.as(undefined)),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning(`GitHub user token unavailable for ${userId}`, cause).pipe(Effect.as(undefined)),
    ),
  );
