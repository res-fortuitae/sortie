import * as ConfigParts from "@sortie/core/ConfigParts";
import * as Config from "effect/Config";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

export interface LinearSettings {
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted<string>;
  readonly webhookSecret: Redacted.Redacted<string>;
  readonly apiUrl: string;
  readonly authorizeUrl: string;
}

/** `None`: the integration is disabled. */
export const LinearConfig: Config.Config<Option.Option<LinearSettings>> = ConfigParts.whenConfigured(
  ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET", "LINEAR_WEBHOOK_SECRET"],
  Config.all({
    clientId: ConfigParts.required("LINEAR_CLIENT_ID"),
    clientSecret: ConfigParts.secret("LINEAR_CLIENT_SECRET"),
    webhookSecret: ConfigParts.secret("LINEAR_WEBHOOK_SECRET"),
    apiUrl: ConfigParts.url("LINEAR_API_URL", "https://api.linear.app"),
    authorizeUrl: ConfigParts.url("LINEAR_AUTHORIZE_URL", "https://linear.app/oauth/authorize"),
  }),
);
