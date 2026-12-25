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
  type TenantTokens,
  type TriggerAllowlist,
} from "@sortie/core";
import { type GitHub, type GitHubApi, type GitHubApp, layerGitHubApiOnApp, layerGitHubApp, layerGitHubOnApp } from "@sortie/github";
import type { SlackThreads } from "@sortie/integration-slack";
import type { RescueLinks } from "@sortie/session";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import { type ConfigServices, layerConfig } from "./Config.ts";
import { type InstallFlows, layerInstallFlows } from "./InstallFlows.ts";
import { layerIntegrations } from "./Integrations.ts";
import { type BranchLeaseStore, layerBranchLeaseStore } from "./BranchLeases.ts";
import { layerOwnerStore, layerOwnerStores, type OwnerStores } from "./OwnerStores.ts";
import { layerRescueLinks } from "./Rescue.ts";
import type { Tenants } from "./Rpc.ts";
import type { Settings } from "./Settings.ts";
import { layerTenantTokens } from "./Tokens.ts";

export type ControlPlaneServices =
  | BranchLeaseStore
  | ConfigServices
  | GitHub
  | GitHubApi
  | GitHubApp
  | Ids
  | InstallFlows
  | Integrations
  | OwnerStores
  | RescueLinks
  | TenantTokens
  | TriggerAllowlist;

/** What this deployment declares. A bad declaration is a build error, not a runtime state. */
export const layerRegistries = (settings: Pick<Settings, "owner">): Layer.Layer<AgentRegistry | McpServerRegistry> =>
  Layer.mergeAll(
    Layer.orDie(layerAgents),
    // Without a workspace there is no install to find, and the server is simply not granted.
    layerMcp(settings.owner.linear.organizationIds[0] ?? "unconfigured"),
  );

/** `threads`: which Slack threads are sessions, asked at the edge only. */
export const layerControlPlane = (
  settings: Settings,
  threads: Layer.Layer<SlackThreads, never, OwnerStores>,
): Layer.Layer<ControlPlaneServices, never, AgentRegistry | HttpClient.HttpClient | Tenants> =>
  layerIntegrations(settings).pipe(
    Layer.provide(threads),
    Layer.provideMerge(
      Layer.mergeAll(
        layerTenantTokens,
        layerOwnerStores.pipe(Layer.provide(layerOwnerStore)),
        layerBranchLeaseStore.pipe(Layer.provide(layerOwnerStore)),
        layerGitHubOnApp,
        layerGitHubApiOnApp,
        layerRescueLinks,
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        layerConfig(settings),
        layerGitHubApp(settings.github),
        layerIds.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
        layerInstallFlows(settings),
        layerTriggerAllowlist(settings.owner),
      ),
    ),
  );
