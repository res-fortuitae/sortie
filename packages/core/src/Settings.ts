/** Limits of every session, and who the owner is. Each integration declares its own settings. */
import * as Config from "effect/Config";
import { list } from "./ConfigParts.ts";

/** Below Cloudflare's 100 MB cap on request bodies. */
const MAX_WORK_BYTES = 95 * 1024 * 1024;

export const Limits = {
  /** Session lifetime per sandbox (the DO deadline; Boat's `autoStop` adds a grace). */
  maxSessionSeconds: 4 * 60 * 60,
  /** Fail a session whose sandbox does not become ready within this window. */
  provisionTimeoutSeconds: 5 * 60,
  maxBudgetUsd: 20,
  maxTurns: 200,
  maxConcurrentSessionsPerTenant: 3,
  /** Between work-in-progress pushes. */
  checkpointSeconds: 5 * 60,
  maxTurnSeconds: 60 * 60,
  /** Largest git push, and (as what cannot be pushed is rescued) rescue upload. Both are streamed. */
  maxPushBytes: MAX_WORK_BYTES,
  maxRescueBytes: MAX_WORK_BYTES,
} as const;

/** Platform-native ids only: never logins, names or emails. */
export interface OwnerSettings {
  readonly linear: { readonly organizationIds: ReadonlyArray<string>; readonly userIds: ReadonlyArray<string> };
  readonly slack: { readonly teamIds: ReadonlyArray<string>; readonly userIds: ReadonlyArray<string> };
  readonly github: {
    readonly userIds: ReadonlyArray<string>;
    readonly repositoryIds: ReadonlyArray<string>;
    readonly installationIds: ReadonlyArray<string>;
  };
  readonly http: { readonly userIds: ReadonlyArray<string> };
}

export const OwnerConfig: Config.Config<OwnerSettings> = Config.all({
  linear: Config.all({ organizationIds: list("OWNER_LINEAR_ORGANIZATION_IDS"), userIds: list("OWNER_LINEAR_USER_IDS") }),
  slack: Config.all({ teamIds: list("OWNER_SLACK_TEAM_IDS"), userIds: list("OWNER_SLACK_USER_IDS") }),
  github: Config.all({
    userIds: list("OWNER_GITHUB_USER_IDS"),
    repositoryIds: list("OWNER_GITHUB_REPOSITORY_IDS"),
    installationIds: list("OWNER_GITHUB_INSTALLATION_IDS"),
  }),
  http: Config.all({ userIds: list("OWNER_HTTP_USER_IDS") }),
});

