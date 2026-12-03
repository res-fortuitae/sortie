import * as ConfigParts from "@sortie/core/ConfigParts";
import * as Config from "effect/Config";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

export interface SlackSettings {
  readonly botToken: Redacted.Redacted<string>;
  readonly signingSecret: Redacted.Redacted<string>;
  readonly apiUrl: string;
}

/** `None`: the integration is disabled. */
export const SlackConfig: Config.Config<Option.Option<SlackSettings>> = ConfigParts.whenConfigured(
  ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET"],
  Config.all({
    botToken: ConfigParts.secret("SLACK_BOT_TOKEN"),
    signingSecret: ConfigParts.secret("SLACK_SIGNING_SECRET"),
    apiUrl: ConfigParts.url("SLACK_API_URL", "https://slack.com/api"),
  }),
);
