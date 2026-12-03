/**
 * The RPC surfaces of the control plane's Durable Objects, as plain
 * interfaces. Every argument and return value is structured-clone data, so
 * the shapes cross the DO RPC boundary unchanged; everything else depends on
 * these interfaces only, which keeps it testable with in-memory fakes.
 */
import {
  DurableStore,
  type InboundEvent,
  OAuthGrant,
  type SessionKey,
  type SessionMcpCredential,
  type SessionStarted,
} from "@sortie/core";
import type { EventPage, Machine, PromptResult, SessionGrant, SessionView, StartResult, UserPrompted } from "@sortie/session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The object could not be reached, or broke while answering; its own log says why. */
export class ObjectUnreachable extends Schema.TaggedError<ObjectUnreachable>()("ObjectUnreachable", {
  object: Schema.Literals(["session", "tenant"]),
  method: Schema.String,
}) {}

/** What was sent does not decode. Its message never quotes it. */
export class MalformedCall extends Schema.TaggedError<MalformedCall>()("MalformedCall", {
  method: Schema.String,
}) {}

/** The failures of an object's own methods, revived on the caller's side. */
export const OBJECT_ERRORS = [DurableStore.StoreError, MalformedCall];
export type ObjectError = DurableStore.StoreError | MalformedCall;
/** What a caller sees. */
export type CallError = ObjectError | ObjectUnreachable;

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
export interface KvRpc<E = CallError> {
  readonly kvGet: (name: string) => Effect.Effect<KvEntry | null, E>;
  readonly kvList: (prefix: string, after: string | null, limit: number | null) => Effect.Effect<ReadonlyArray<KvEntry>, E>;
  /** All or nothing. */
  readonly kvWrite: (writes: ReadonlyArray<KvWrite>) => Effect.Effect<void, E>;
  /** Put `next` if the entry still is `current`. */
  readonly kvSwap: (name: string, current: KvEntry | null, next: unknown) => Effect.Effect<boolean, E>;
}

export interface TenantRpc<E = CallError> extends KvRpc<E> {
  readonly getInstall: () => Effect.Effect<TenantInstall | null, E>;
  readonly saveInstall: (install: TenantInstall) => Effect.Effect<void, E>;
  readonly saveInstallGrant: (grant: OAuthGrant) => Effect.Effect<void, E>;
  readonly setWorkspaceModelKey: (key: string | null) => Effect.Effect<void, E>;
  readonly setUserModelKey: (userId: string, key: string | null) => Effect.Effect<void, E>;
  /** The user's own key overrides the workspace key. */
  readonly resolveModelKey: (userId: string) => Effect.Effect<ModelKey | null, E>;
  readonly getGitHub: (userId: string) => Effect.Effect<TenantGitHubLink | null, E>;
  readonly saveGitHub: (userId: string, link: TenantGitHubLink) => Effect.Effect<void, E>;
  readonly saveGitHubGrant: (userId: string, grant: OAuthGrant) => Effect.Effect<void, E>;
  readonly clearGitHub: (userId: string) => Effect.Effect<void, E>;
  /** A short lease serializing token refreshes for `subject`. */
  readonly beginRefresh: (subject: string, ttlMs: number) => Effect.Effect<boolean, E>;
  readonly endRefresh: (subject: string) => Effect.Effect<void, E>;
  readonly status: () => Effect.Effect<TenantStatus, E>;
  readonly userStatus: (userId: string) => Effect.Effect<UserStatus, E>;
}

// ── SessionDO ───────────────────────────────────────────────────────────────

export type ProxyGrant = SessionGrant;

/** Unsealed, for this one call: redacted values do not survive it. */
export type SessionCredentialsEncoded = Readonly<Record<string, typeof SessionMcpCredential.Encoded>>;

export type StopRequested = Extract<InboundEvent, { _tag: "StopRequested" }>;

export interface SessionRpc<E = CallError> {
  /** Idempotent: a session that exists is returned; a new message to it is a follow-up. */
  readonly start: (event: SessionStarted, origin: string) => Effect.Effect<StartResult, E>;
  /** Idempotent by `messageId`. */
  readonly prompt: (event: UserPrompted, credentials?: SessionCredentialsEncoded) => Effect.Effect<PromptResult, E>;
  /** `null` from any of these: no such session. */
  readonly stop: (event?: StopRequested) => Effect.Effect<SessionView | null, E>;
  readonly resume: () => Effect.Effect<SessionView | null, E>;
  readonly status: () => Effect.Effect<SessionView | null, E>;
  readonly events: (after: number, limit: number) => Effect.Effect<EventPage | null, E>;
  readonly authorize: (token: string) => Effect.Effect<ProxyGrant | null, E>;
  readonly audit: (calls: ReadonlyArray<Machine.McpCall>) => Effect.Effect<void, E>;
  /** Re-check timers and owed work, as the alarm does. */
  readonly sweep: () => Effect.Effect<void, E>;
}

// ── who to ask ──────────────────────────────────────────────────────────────

/** The sessions' Durable Objects. */
export class Sessions extends Context.Service<Sessions, { readonly get: (sessionKey: SessionKey) => SessionRpc }>()(
  "@sortie/control-plane/Sessions",
) {}

/** The tenants' Durable Objects. */
export class Tenants extends Context.Service<
  Tenants,
  { readonly get: (source: string, tenantId: string) => TenantRpc }
>()("@sortie/control-plane/Tenants") {}
