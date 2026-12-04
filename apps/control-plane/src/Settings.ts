/**
 * Every runtime setting of the deployment. Alchemy resolves each `Config` at
 * plan time (from `.env` locally) and binds it onto the Worker, so the same
 * values are readable from the Worker and from every Durable Object.
 *
 * Each integration declares its own; upstream URLs are configurable so `alchemy
 * dev` can point them at the local fakes in `apps/fakes`.
 */
import { OwnerConfig, secret, secretJson, text, url, whenConfigured } from "@sortie/core";
import { GitHubAppConfig } from "@sortie/github";
import { GitHubTriggerConfig } from "@sortie/integration-github";
import { HttpConfig } from "@sortie/integration-http";
import { LinearConfig } from "@sortie/integration-linear";
import { SlackConfig } from "@sortie/integration-slack";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const EncryptionKeyConfig = secret("ENCRYPTION_KEY");

const McpSecrets = Schema.Record(Schema.String, Schema.RedactedFromValue(Schema.NonEmptyString));

export const SettingsConfig = Config.all({
  encryptionKey: EncryptionKeyConfig,
  /** Origin of links in messages. Unset: the one the request arrived on. */
  publicUrl: text("PUBLIC_URL"),
  /**
   * Origin the sandbox uses to reach the Worker (control WebSocket, git and
   * LLM proxies). Boat sandboxes run in the cloud, so under `alchemy dev`
   * this must be a public URL tunnelled to the local Worker (for example
   * `cloudflared tunnel --url http://localhost:1337`). Defaults to the
   * origin the webhook arrived on.
   */
  vmPublicUrl: text("VM_PUBLIC_URL"),
  agentSourceRepository: text("SORTIE_AGENT_SOURCE_REPOSITORY"),

  linear: LinearConfig,
  slack: SlackConfig,
  githubTrigger: GitHubTriggerConfig,
  http: HttpConfig,
  github: GitHubAppConfig,
  /** Who may start, prompt and stop sessions (see `TriggerAllowlist`). */
  owner: OwnerConfig,

  claude: Config.all({
    /** Bootstrap subscription token (`claude setup-token`); the vault's stored one wins. */
    oauthToken: whenConfigured(["CLAUDE_CODE_OAUTH_TOKEN"], secret("CLAUDE_CODE_OAUTH_TOKEN")),
  }),

  mcp: Config.all({
    /** JSON object of secret name → bearer token for the MCP registry. */
    secrets: secretJson("MCP_SECRETS", McpSecrets).pipe(
      Config.map(Option.getOrElse((): Readonly<Record<string, Redacted.Redacted<string>>> => ({}))),
    ),
  }),

  boat: Config.all({
    /** Boat environment session sandboxes attach to (it carries the network policy). */
    environment: text("BOAT_ENVIRONMENT"),
  }),

  /** Opens `/admin` and the app installs (HTTP Basic, any user name). Unset: they do not exist. */
  adminPassword: whenConfigured(["ADMIN_PASSWORD"], secret("ADMIN_PASSWORD")),

  /** Optional cap on every session's VM lifetime (seconds). */
  limitOverrides: Config.all({
    maxSessionSeconds: text("SESSION_MAX_SECONDS").pipe(
      Config.flatMap(
        Option.match({
          onNone: () => Config.succeed(Option.none<number>()),
          onSome: () => Config.Int("SESSION_MAX_SECONDS").pipe(Config.map(Option.some)),
        }),
      ),
    ),
  }),

  anthropic: Config.all({ apiUrl: url("ANTHROPIC_API_URL", "https://api.anthropic.com") }),
});

export type Settings = Config.Success<typeof SettingsConfig>;
