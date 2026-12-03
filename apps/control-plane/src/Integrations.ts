/**
 * The integration registry — THE extension point of the control plane.
 *
 * Every enabled integration is one line in `enabled` below: its service tag
 * and its Layer.
 *
 * Nothing else in the control plane names an integration.
 */
import { Integrations, makeIntegrations, TenantTokens } from "@sortie/core";
import type { GitHubApi } from "@sortie/github";
import { GitHubIntegration, layerGitHubIntegration } from "@sortie/integration-github";
import type { AgentRegistry, Ids, InstallFlow, Integration, Settings, TriggerAllowlist } from "@sortie/core";
import { HttpIntegration, layerHttp } from "@sortie/integration-http";
import { layerLinear, LinearIntegration } from "@sortie/integration-linear";
import { layerSlack, SlackIntegration, type SlackThreads } from "@sortie/integration-slack";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import { layerTenantTokens, type TenantLookup } from "./Tokens.ts";

/** What an integration may depend on. */
export type IntegrationDeps = HttpClient.HttpClient | TriggerAllowlist | AgentRegistry | Ids | GitHubApi | SlackThreads;
type Deps = IntegrationDeps | TenantTokens;

/** Build one integration's Layer and pull its `Integration` out of it. */
const integration = <I>(
  tag: Context.Key<I, Integration>,
  layer: Layer.Layer<I, never, Deps>,
): Effect.Effect<Integration, never, Deps | Scope.Scope> =>
  Layer.build(layer).pipe(Effect.map((context) => Context.get(context, tag)));

/** An integration without settings is disabled. */
const enabled = (settings: Settings) => [
  ...Option.toArray(settings.linear).map((linear) => integration(LinearIntegration, layerLinear(linear))),
  ...Option.toArray(settings.slack).map((slack) => integration(SlackIntegration, layerSlack(slack))),
  ...Option.toArray(settings.githubTrigger).map((github) => integration(GitHubIntegration, layerGitHubIntegration(github))),
  ...Option.toArray(settings.http).map((http) => integration(HttpIntegration, layerHttp(http))),
];

/**
 * Provides the `Integrations` registry and `TenantTokens` (TenantDO-backed,
 * refreshing through each integration's `install.refresh`).
 */
export const IntegrationsLive = (
  settings: Settings,
  tenants: TenantLookup,
): Layer.Layer<Integrations | TenantTokens, never, IntegrationDeps> => {
  // Integrations depend on TenantTokens, and TenantTokens refreshes through
  // the integrations' install flows: break the cycle with a late-bound map.
  const installs = new Map<string, InstallFlow>();
  const tokens = layerTenantTokens(tenants, (source) => installs.get(source));
  const registry = Layer.effect(
    Integrations,
    Effect.gen(function* () {
      const all = yield* Effect.all(enabled(settings));
      for (const i of all) if (i.install) installs.set(i.id, i.install);
      return makeIntegrations(all);
    }),
  ).pipe(Layer.provide(tokens));
  return Layer.merge(registry, tokens);
};
