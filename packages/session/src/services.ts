/** What the engine needs beyond the services of `@sortie/core`. */
import type { DurableStore, RepoRef, Requester } from "@sortie/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { EnvironmentCaps } from "./Limits.ts";
import type { GitIdentity } from "./Prompt.ts";

/** The parts of an environment a session depends on. */
export interface SessionEnvironment {
  readonly id: string;
  readonly repo: RepoRef;
  readonly workdir: string;
  readonly setupCommands: ReadonlyArray<string>;
  readonly limits: EnvironmentCaps;
}

export class EnvironmentCatalog extends Context.Service<
  EnvironmentCatalog,
  { readonly get: (id: string) => SessionEnvironment | undefined }
>()("@sortie/session/EnvironmentCatalog") {}

export class RepositoryLookupFailed extends Schema.TaggedError<RepositoryLookupFailed>()("RepositoryLookupFailed", {
  message: Schema.String,
}) {}

/** Resolves a selected repository's default branch without assuming the environment's branch. */
export class RepositoryBranches extends Context.Service<
  RepositoryBranches,
  { readonly defaultBranch: (repo: Pick<RepoRef, "owner" | "name">) => Effect.Effect<string, RepositoryLookupFailed> }
>()("@sortie/session/RepositoryBranches") {}

export class SessionSettings extends Context.Service<
  SessionSettings,
  {
    /** Origin sandboxes reach the control plane on; absent: the one the session was requested through. */
    readonly vmOrigin: Option.Option<string>;
    readonly agentSourceRepository: Option.Option<string>;
    readonly maxSessionSeconds: Option.Option<number>;
  }
>()("@sortie/session/SessionSettings") {}

export interface Actor {
  readonly source: string;
  readonly tenantId: string;
  readonly externalSessionId: string;
  readonly requester: Requester;
}

/** Who the commits are by. Falls back to the app, never fails. */
export class GitIdentities extends Context.Service<
  GitIdentities,
  { readonly resolve: (actor: Actor, repo: RepoRef) => Effect.Effect<GitIdentity> }
>()("@sortie/session/GitIdentities") {}

/** Anthropic API keys, for `api_key` agents only. */
export class ModelKeys extends Context.Service<
  ModelKeys,
  {
    readonly available: (actor: Actor) => Effect.Effect<boolean, DurableStore.StoreError>;
    /** Where the requester adds one. */
    readonly settingsUrl: (actor: Actor, origin: string) => Effect.Effect<string>;
  }
>()("@sortie/session/ModelKeys") {}

export class SealFailed extends Schema.TaggedError<SealFailed>()("SealFailed", {}) {}

/** Encryption of what one session keeps at rest. */
export class SessionSecrets extends Context.Service<
  SessionSecrets,
  {
    readonly seal: (text: Redacted.Redacted<string>) => Effect.Effect<string>;
    readonly open: (sealed: string) => Effect.Effect<Redacted.Redacted<string>, SealFailed>;
  }
>()("@sortie/session/SessionSecrets") {}

/** Signed, expiring download links of rescued work. */
export class RescueLinks extends Context.Service<
  RescueLinks,
  { readonly sign: (key: string, origin: string) => Effect.Effect<string> }
>()("@sortie/session/RescueLinks") {}

/** Work that outlives the request that caused it. The alarm repeats whatever this loses. */
export class Background extends Context.Service<
  Background,
  { readonly run: (effect: Effect.Effect<void>) => Effect.Effect<void> }
>()("@sortie/session/Background") {}
