import * as ConfigParts from "@sortie/core/ConfigParts";
import * as Config from "effect/Config";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

/** Of the trigger; the App itself is `GitHubAppConfig`. */
export interface GitHubTriggerSettings {
  readonly webhookSecret: Redacted.Redacted<string>;
}

/** `None`: the integration is disabled. */
export const GitHubTriggerConfig: Config.Config<Option.Option<GitHubTriggerSettings>> = ConfigParts.whenConfigured(
  ["GITHUB_WEBHOOK_SECRET"],
  Config.all({ webhookSecret: ConfigParts.secret("GITHUB_WEBHOOK_SECRET") }),
);
