/**
 * The runtime services every control-plane host (Worker, SessionDO) builds:
 * integrations, agents, the GitHub App client, and the deployment-wide stores.
 */
import { layerAgents, layerMcp } from "@sortie/agents";
import {
  type AgentRegistry,
  type Ids,
  type Integrations,
  layerIds,
  layerTriggerAllowlist,
  type McpServerRegistry,
  type Settings,
  type TenantTokens,
  type TriggerAllowlist,
} from "@sortie/core";
import { type GitHub, type GitHubSettings, layerGitHub } from "@sortie/github";
import { RescueLinks } from "@sortie/session";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { IntegrationsLive } from "./Integrations.ts";
import { layerOwnerStores, ownerStore, type OwnerStores } from "./OwnerStores.ts";
import { layerRescueLinks } from "./Rescue.ts";
import type { TenantLookup } from "./Tokens.ts";

export const githubSettings = (settings: Settings): GitHubSettings => ({
  appId: settings.github.appId,
  appSlug: settings.github.appSlug,
  privateKey: Redacted.value(settings.github.privateKey),
  clientId: settings.github.clientId,
  clientSecret: Redacted.value(settings.github.clientSecret),
  apiUrl: settings.github.apiUrl,
  webUrl: settings.github.webUrl,
  gitUrl: settings.github.gitUrl,
});

export type ControlPlaneServices =
  | Integrations
  | TenantTokens
  | GitHub
  | AgentRegistry
  | McpServerRegistry
  | TriggerAllowlist
  | Ids
  | OwnerStores
  | RescueLinks
  | HttpClient.HttpClient;

export const layerControlPlane = (settings: Settings, tenants: TenantLookup): Layer.Layer<ControlPlaneServices> =>
  IntegrationsLive(settings, tenants).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerGitHub(githubSettings(settings)),
        // A bad declaration is a build error, not a runtime state.
        Layer.orDie(layerAgents),
        layerMcp,
        layerTriggerAllowlist(settings.owner),
        layerIds.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
        layerOwnerStores(settings, ownerStore(tenants)),
        layerRescueLinks(settings.encryptionKey, settings.publicUrl),
      ),
    ),
    Layer.provideMerge(FetchHttpClient.layer),
  );
