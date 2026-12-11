/** One session's engine over whatever hosts it (a Durable Object, a test). */
import {
  type AgentRegistry,
  Crypto,
  layerEventOutbox,
  type McpServerRegistry,
  type RunnerChannel,
  type SandboxProvider,
  type SessionStore,
} from "@sortie/core";
import {
  type Background,
  EnvironmentCatalog,
  layerSessionEngine,
  SealFailed,
  type SessionEngine,
  type SessionEnvironment,
  SessionSecrets,
  SessionSettings,
} from "@sortie/session";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { EncryptionKey } from "./Config.ts";
import { layerBranchLeases } from "./BranchLeases.ts";
import { layerGitIdentities, layerModelKeys, layerPullRequests, layerRepositoryBranches } from "./GitHubActors.ts";
import type { Tenants } from "./Rpc.ts";
import { layerControlPlane } from "./Services.ts";
import type { Settings } from "./Settings.ts";
import { layerNoSlackThreads } from "./Threads.ts";

/** What one session keeps at rest is sealed. */
const layerSessionSecrets: Layer.Layer<SessionSecrets, never, EncryptionKey> = Layer.effect(
  SessionSecrets,
  Effect.map(EncryptionKey, ({ key }) => {
    const secret = Redacted.value(key);
    return {
      seal: (text) => Crypto.seal(secret, Redacted.value(text)),
      open: (sealed) =>
        Crypto.open(secret, sealed).pipe(
          Effect.map((text) => Redacted.make(text)),
          Effect.mapError(() => new SealFailed()),
        ),
    };
  }),
);

export interface SessionOptions {
  readonly settings: Settings;
  readonly environments: ReadonlyArray<SessionEnvironment>;
}

export const layerSession = ({
  settings,
  environments,
}: SessionOptions): Layer.Layer<
  SessionEngine,
  never,
  | AgentRegistry
  | Background
  | HttpClient.HttpClient
  | McpServerRegistry
  | RunnerChannel
  | SandboxProvider
  | SessionStore
  | Tenants
> => {
  const byId = new Map(environments.map((spec) => [spec.id, spec] as const));
  return layerSessionEngine.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventOutbox,
        Layer.succeed(EnvironmentCatalog, { get: (id) => byId.get(id) }),
        Layer.succeed(SessionSettings, {
          vmOrigin: settings.vmPublicUrl,
          agentSourceRepository: settings.agentSourceRepository,
          maxSessionSeconds: settings.limitOverrides.maxSessionSeconds,
        }),
        layerSessionSecrets,
        layerModelKeys,
        layerPullRequests,
        layerGitIdentities,
        layerRepositoryBranches,
        layerBranchLeases,
      ),
    ),
    Layer.provide(layerControlPlane(settings, layerNoSlackThreads)),
  );
};
