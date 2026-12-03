/**
 * The runtime services every control-plane host (Worker, SessionDO) builds:
 * the integration registry + `TenantTokens`, the GitHub App client, the agent
 * registry and an `HttpClient` (workerd `fetch`).
 */
import { layerAgents } from "@sortie/agents";
import type { Settings } from "@sortie/core";
import { layerGitHub, type GitHubSettings } from "@sortie/github";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { IntegrationsLive } from "./Integrations.ts";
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

export const ControlPlaneServices = (settings: Settings, tenants: TenantLookup) =>
  Layer.mergeAll(IntegrationsLive(settings, tenants), layerGitHub(githubSettings(settings)), Layer.orDie(layerAgents)).pipe(
    Layer.provideMerge(FetchHttpClient.layer),
  );
