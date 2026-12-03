/** One session's engine over whatever hosts it (a Durable Object, a test). */
import {
  type AgentRegistry,
  Crypto,
  layerEventOutbox,
  type McpServerRegistry,
  type RunnerChannel,
  type SandboxProvider,
  type SessionStore,
  type Settings,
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
import { layerGitIdentities, layerModelKeys, layerPullRequests } from "./GitHubActors.ts";
import { layerControlPlane } from "./Services.ts";
import { layerNoSlackThreads } from "./Threads.ts";
import type { TenantLookup } from "./Tokens.ts";

/** What one session keeps at rest is sealed. */
export const layerSessionSecrets = (encryptionKey: Redacted.Redacted<string>): Layer.Layer<SessionSecrets> => {
  const secret = Redacted.value(encryptionKey);
  return Layer.succeed(SessionSecrets, {
    seal: (text) => Crypto.seal(secret, Redacted.value(text)),
    open: (sealed) =>
      Crypto.open(secret, sealed).pipe(
        Effect.map((text) => Redacted.make(text)),
        Effect.mapError(() => new SealFailed()),
      ),
  });
};

export interface SessionOptions {
  readonly settings: Settings;
  readonly environments: ReadonlyArray<SessionEnvironment>;
  readonly tenants: TenantLookup;
}

export const layerSession = ({
  settings,
  environments,
  tenants,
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
> => {
  const byId = new Map(environments.map((spec) => [spec.id, spec] as const));
  return layerSessionEngine.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventOutbox,
        Layer.succeed(EnvironmentCatalog, { get: (id) => byId.get(id) }),
        Layer.succeed(SessionSettings, {
          vmOrigin: settings.vmPublicUrl,
          maxSessionSeconds: settings.limitOverrides.maxSessionSeconds,
        }),
        layerSessionSecrets(settings.encryptionKey),
        layerModelKeys(tenants, settings.encryptionKey, settings.publicUrl),
        layerPullRequests(tenants),
        layerGitIdentities(tenants, settings.github.appSlug),
      ),
    ),
    Layer.provide(layerControlPlane(settings, tenants, layerNoSlackThreads)),
  );
};
