/**
 * The RPC surfaces of the control plane's Durable Objects, as plain
 * interfaces. Every argument and return value is structured-clone data, so
 * the shapes cross the DO RPC boundary unchanged; everything else depends on
 * these interfaces only, which keeps it testable with in-memory fakes.
 */
import type { InboundEvent, OAuthGrant } from "@sortie/core";
import type { EventPage, PromptResult, SessionGrant, SessionView, StartResult } from "@sortie/session";
import type * as Effect from "effect/Effect";

// ── TenantDO ────────────────────────────────────────────────────────────────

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
}

export interface UserStatus {
  readonly hasPersonalKey: boolean;
  readonly hasWorkspaceKey: boolean;
  readonly github: GitHubIdentity | null;
}

/** A stored value, or nothing. Values are JSON. */
export interface KvEntry {
  readonly name: string;
  readonly value: unknown;
}

export type KvWrite =
  | { readonly _tag: "Put"; readonly name: string; readonly value: unknown }
  | { readonly _tag: "Remove"; readonly name: string };

/** Enough of a key-value store to be a `DurableStore` from afar (`Kv.ts`). */
export interface KvRpc {
  readonly kvGet: (name: string) => Effect.Effect<KvEntry | null>;
  readonly kvList: (prefix: string, after: string | null, limit: number | null) => Effect.Effect<ReadonlyArray<KvEntry>>;
  /** All or nothing. */
  readonly kvWrite: (writes: ReadonlyArray<KvWrite>) => Effect.Effect<void>;
  /** Put `next` if the entry still is `current`. */
  readonly kvSwap: (name: string, current: KvEntry | null, next: unknown) => Effect.Effect<boolean>;
}

export interface TenantRpc extends KvRpc {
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
  /** A short lease serializing token refreshes for `subject`. */
  readonly beginRefresh: (subject: string, ttlMs: number) => Effect.Effect<boolean>;
  readonly endRefresh: (subject: string) => Effect.Effect<void>;
  readonly status: () => Effect.Effect<TenantStatus>;
  readonly userStatus: (userId: string) => Effect.Effect<UserStatus>;
}

// ── SessionDO ───────────────────────────────────────────────────────────────

export type ProxyGrant = SessionGrant;

export interface SessionRpc {
  /** Idempotent: a session that exists is returned. */
  readonly start: (event: InboundEvent, origin: string) => Effect.Effect<StartResult>;
  /** Idempotent by `messageId`. */
  readonly prompt: (event: InboundEvent) => Effect.Effect<PromptResult>;
  /** `null` from any of these: no such session. */
  readonly stop: () => Effect.Effect<SessionView | null>;
  readonly resume: () => Effect.Effect<SessionView | null>;
  readonly status: () => Effect.Effect<SessionView | null>;
  readonly events: (after: number, limit: number) => Effect.Effect<EventPage | null>;
  readonly authorize: (token: string) => Effect.Effect<ProxyGrant | null>;
  /** Re-check timers and owed work, as the alarm does. */
  readonly sweep: () => Effect.Effect<void>;
}
