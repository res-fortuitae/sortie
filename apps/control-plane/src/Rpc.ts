/**
 * The RPC surfaces of the control plane's Durable Objects, as plain
 * interfaces. Every argument and return value is structured-clone data, so
 * the shapes cross the DO RPC boundary unchanged; everything else depends on
 * these interfaces only, which keeps it testable with in-memory fakes.
 */
import { OAuthGrant, type SessionKey, type SessionMcpCredential, type SessionStarted } from "@sortie/core";
import type { EventPage, Machine, PromptResult, SessionGrant, SessionView, StartResult, UserPrompted } from "@sortie/session";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// ── TenantDO ────────────────────────────────────────────────────────────────

export const GitHubIdentity = Schema.Struct({
  id: Schema.Finite,
  login: Schema.String,
  name: Schema.optionalKey(Schema.String),
  noreplyEmail: Schema.String,
});
export type GitHubIdentity = typeof GitHubIdentity.Type;

export const TenantInstall = Schema.Struct({ grant: OAuthGrant, tenantName: Schema.String });
export type TenantInstall = typeof TenantInstall.Type;

export const TenantGitHubLink = Schema.Struct({ grant: OAuthGrant, identity: GitHubIdentity });
export type TenantGitHubLink = typeof TenantGitHubLink.Type;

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

/** Unsealed, for this one call: redacted values do not survive it. */
export type SessionCredentialsEncoded = Readonly<Record<string, typeof SessionMcpCredential.Encoded>>;

/** A call that cannot be made, or that failed, dies. */
export type SessionLookup = (sessionKey: SessionKey) => SessionRpc;

export interface SessionRpc {
  /** Idempotent: a session that exists is returned; a new message to it is a follow-up. */
  readonly start: (event: SessionStarted, origin: string) => Effect.Effect<StartResult>;
  /** Idempotent by `messageId`. */
  readonly prompt: (event: UserPrompted, credentials?: SessionCredentialsEncoded) => Effect.Effect<PromptResult>;
  /** `null` from any of these: no such session. */
  readonly stop: () => Effect.Effect<SessionView | null>;
  readonly resume: () => Effect.Effect<SessionView | null>;
  readonly status: () => Effect.Effect<SessionView | null>;
  readonly events: (after: number, limit: number) => Effect.Effect<EventPage | null>;
  readonly authorize: (token: string) => Effect.Effect<ProxyGrant | null>;
  readonly audit: (calls: ReadonlyArray<Machine.McpCall>) => Effect.Effect<void>;
  /** Re-check timers and owed work, as the alarm does. */
  readonly sweep: () => Effect.Effect<void>;
}
