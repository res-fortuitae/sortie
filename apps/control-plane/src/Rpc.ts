/**
 * The RPC surfaces of the control plane's Durable Objects, as plain
 * interfaces. Every argument and return value is structured-clone data (no
 * classes, no Effects, no Options), so the shapes cross the DO RPC boundary
 * unchanged. The DO classes implement these (`satisfies`), and the pure
 * modules (token refresh, proxies, pages) depend only on these interfaces,
 * which keeps them testable with in-memory fakes.
 */
import type { InboundEvent, OAuthGrant } from "@sortie/core";
import type * as Effect from "effect/Effect";

// ---------------------------------------------------------------------------
// TenantDO
// ---------------------------------------------------------------------------

export interface GitHubIdentity {
  readonly id: number;
  readonly login: string;
  readonly name?: string;
  readonly noreplyEmail: string;
}

export interface TenantInstall {
  readonly grant: OAuthGrant;
  readonly tenantName: string;
}

export interface TenantGitHubLink {
  readonly grant: OAuthGrant;
  readonly identity: GitHubIdentity;
}

export interface ModelKey {
  readonly key: string;
  readonly origin: "user" | "workspace";
}

export interface TenantStatus {
  readonly installed: boolean;
  readonly tenantName: string | null;
  readonly hasWorkspaceKey: boolean;
  readonly activeSessions: ReadonlyArray<string>;
}

export interface UserStatus {
  readonly hasPersonalKey: boolean;
  readonly hasWorkspaceKey: boolean;
  readonly github: GitHubIdentity | null;
}

export interface TenantRpc {
  readonly getInstall: () => Effect.Effect<TenantInstall | null>;
  readonly saveInstall: (install: TenantInstall) => Effect.Effect<void>;
  readonly saveInstallGrant: (grant: OAuthGrant) => Effect.Effect<void>;
  readonly setWorkspaceModelKey: (key: string | null) => Effect.Effect<void>;
  readonly setUserModelKey: (userId: string, key: string | null) => Effect.Effect<void>;
  /** The user's own key overrides the workspace key. */
  readonly resolveModelKey: (userId: string) => Effect.Effect<ModelKey | null>;
  readonly getGitHub: (userId: string) => Effect.Effect<TenantGitHubLink | null>;
  readonly saveGitHub: (userId: string, link: TenantGitHubLink) => Effect.Effect<void>;
  readonly saveGitHubGrant: (userId: string, grant: OAuthGrant) => Effect.Effect<void>;
  readonly clearGitHub: (userId: string) => Effect.Effect<void>;
  /** Idempotent: a session that already holds a slot gets `true` again. */
  readonly acquireSlot: (sessionKey: string, max: number) => Effect.Effect<boolean>;
  readonly releaseSlot: (sessionKey: string) => Effect.Effect<void>;
  /** A short lease serializing token refreshes for `subject`. */
  readonly beginRefresh: (subject: string, ttlMs: number) => Effect.Effect<boolean>;
  readonly endRefresh: (subject: string) => Effect.Effect<void>;
  readonly status: () => Effect.Effect<TenantStatus>;
  readonly userStatus: (userId: string) => Effect.Effect<UserStatus>;
}

// ---------------------------------------------------------------------------
// SessionDO
// ---------------------------------------------------------------------------

/** What the git / LLM proxies learn about a session from its bearer. */
export interface ProxyGrant {
  readonly sessionKey: string;
  readonly source: string;
  readonly tenantId: string;
  readonly requesterId: string;
  readonly repo: { readonly owner: string; readonly name: string };
  readonly branch: string;
  readonly costUsd: number;
  readonly maxBudgetUsd: number;
}

export interface SessionSummary {
  readonly sessionKey: string;
  readonly status: string;
  readonly microvmId: string | null;
}

export interface SessionRpc {
  readonly start: (event: InboundEvent, origin: string) => Effect.Effect<SessionSummary>;
  readonly prompt: (event: InboundEvent, origin: string) => Effect.Effect<SessionSummary | null>;
  readonly stop: () => Effect.Effect<SessionSummary | null>;
  readonly resume: () => Effect.Effect<SessionSummary | null>;
  readonly authorize: (token: string) => Effect.Effect<ProxyGrant | null>;
  readonly recordUsage: (costUsd: number) => Effect.Effect<number>;
  readonly sweep: () => Effect.Effect<SessionSummary | null>;
}

// ---------------------------------------------------------------------------
// RegistryDO
// ---------------------------------------------------------------------------

export interface RegistryEntry {
  readonly sessionKey: string;
  readonly microvmId: string;
  readonly envId: string;
  /** Epoch ms after which the VM is overdue. */
  readonly deadline: number;
}

export interface RegistryRpc {
  readonly register: (entry: RegistryEntry) => Effect.Effect<void>;
  readonly unregister: (sessionKey: string) => Effect.Effect<void>;
  readonly list: () => Effect.Effect<ReadonlyArray<RegistryEntry>>;
}
