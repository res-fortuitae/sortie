/** The settings handlers and services ask for, each on its own. */
import type { OwnerSettings } from "@sortie/core";
import type { HttpSettings } from "@sortie/integration-http";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import type { Settings } from "./Settings.ts";

type Secret = Redacted.Redacted<string>;

/** Seals what is stored and signs links. */
export class EncryptionKey extends Context.Service<EncryptionKey, { readonly key: Secret }>()(
  "@sortie/control-plane/EncryptionKey",
) {}

/** Where links in messages point. */
export class PublicOrigin extends Context.Service<
  PublicOrigin,
  {
    /** The configured origin, else the one given; without a trailing slash. */
    readonly resolve: (arrivedOn: string) => string;
  }
>()("@sortie/control-plane/PublicOrigin") {}

/** `None`: there are no admin pages. */
export class AdminPassword extends Context.Service<AdminPassword, { readonly password: Option.Option<Secret> }>()(
  "@sortie/control-plane/AdminPassword",
) {}

export class AnthropicApi extends Context.Service<AnthropicApi, { readonly url: string }>()(
  "@sortie/control-plane/AnthropicApi",
) {}

export class GitHubAppName extends Context.Service<GitHubAppName, { readonly slug: string }>()(
  "@sortie/control-plane/GitHubAppName",
) {}

/** Used until the owner stores others. */
export class BootstrapCredentials extends Context.Service<
  BootstrapCredentials,
  { readonly claudeToken: Option.Option<Secret>; readonly mcpSecrets: Readonly<Record<string, Secret>> }
>()("@sortie/control-plane/BootstrapCredentials") {}

/** Workspaces the app may be installed in. */
export class InstallPolicy extends Context.Service<
  InstallPolicy,
  { readonly allows: (source: string, tenantId: string) => boolean }
>()("@sortie/control-plane/InstallPolicy") {}

/** `/v1`; `None`: it does not exist. */
export class HttpApiConfig extends Context.Service<
  HttpApiConfig,
  { readonly settings: Option.Option<HttpSettings>; readonly ownerId: string }
>()("@sortie/control-plane/HttpApiConfig") {}

export type ConfigServices =
  | AdminPassword
  | AnthropicApi
  | BootstrapCredentials
  | EncryptionKey
  | GitHubAppName
  | HttpApiConfig
  | InstallPolicy
  | PublicOrigin;

/** Strip a trailing slash so paths can be appended with a leading one. */
export const trimOrigin = (origin: string): string => origin.replace(/\/+$/, "");

export const layerPublicOrigin = (configured: Option.Option<string>): Layer.Layer<PublicOrigin> =>
  Layer.succeed(PublicOrigin, { resolve: (arrivedOn) => trimOrigin(Option.getOrElse(configured, () => arrivedOn)) });

/** Fails closed: an empty list allows no workspace. */
export const layerInstallPolicy = (owner: Pick<OwnerSettings, "linear">): Layer.Layer<InstallPolicy> =>
  Layer.succeed(InstallPolicy, {
    allows: (source, tenantId) => source === "linear" && owner.linear.organizationIds.includes(tenantId),
  });

export const layerConfig = (settings: Settings): Layer.Layer<ConfigServices> =>
  Layer.mergeAll(
    Layer.succeed(EncryptionKey, { key: settings.encryptionKey }),
    layerPublicOrigin(settings.publicUrl),
    Layer.succeed(AdminPassword, { password: settings.adminPassword }),
    Layer.succeed(AnthropicApi, { url: settings.anthropic.apiUrl }),
    Layer.succeed(GitHubAppName, { slug: settings.github.appSlug }),
    Layer.succeed(BootstrapCredentials, { claudeToken: settings.claude.oauthToken, mcpSecrets: settings.mcp.secrets }),
    layerInstallPolicy(settings.owner),
    Layer.succeed(HttpApiConfig, { settings: settings.http, ownerId: settings.owner.http.userIds[0] ?? "owner" }),
  );
