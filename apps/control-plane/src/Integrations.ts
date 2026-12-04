/**
 * The integration registry — THE extension point of the control plane.
 *
 * Every enabled integration is one line in `enabled` below: its service tag
 * and its Layer.
 *
 * Nothing else in the control plane names an integration (but `InstallFlows.ts`,
 * for an app that is installed through OAuth).
 */
import { Integrations, makeIntegrations, type TenantTokens } from "@sortie/core";
import type { GitHubApi } from "@sortie/github";
import { GitHubIntegration, layerGitHubIntegration } from "@sortie/integration-github";
import type { AgentRegistry, Ids, Integration, TriggerAllowlist } from "@sortie/core";
import { HttpIntegration, layerHttp } from "@sortie/integration-http";
import { layerLinear, LinearIntegration } from "@sortie/integration-linear";
import { layerSlack, SlackIntegration, type SlackThreads } from "@sortie/integration-slack";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type { Settings } from "./Settings.ts";

/** What an integration may depend on. */
export type IntegrationDeps =
  | AgentRegistry
  | GitHubApi
  | HttpClient.HttpClient
  | Ids
  | SlackThreads
  | TenantTokens
  | TriggerAllowlist;

/** Build one integration's Layer and pull its `Integration` out of it. */
const integration = <I>(
  tag: Context.Key<I, Integration>,
  layer: Layer.Layer<I, never, IntegrationDeps>,
): Effect.Effect<Integration, never, IntegrationDeps | Scope.Scope> =>
  Layer.build(layer).pipe(Effect.map((context) => Context.get(context, tag)));

export type IntegrationSettings = Pick<Settings, "linear" | "slack" | "githubTrigger" | "http">;

/** An integration without settings is disabled. */
const enabled = (settings: IntegrationSettings) => [
  ...Option.toArray(settings.linear).map((linear) => integration(LinearIntegration, layerLinear(linear))),
  ...Option.toArray(settings.slack).map((slack) => integration(SlackIntegration, layerSlack(slack))),
  ...Option.toArray(settings.githubTrigger).map((github) => integration(GitHubIntegration, layerGitHubIntegration(github))),
  ...Option.toArray(settings.http).map((http) => integration(HttpIntegration, layerHttp(http))),
];

export const layerIntegrations = (settings: IntegrationSettings): Layer.Layer<Integrations, never, IntegrationDeps> =>
  Layer.effect(Integrations, Effect.map(Effect.all(enabled(settings)), makeIntegrations));
