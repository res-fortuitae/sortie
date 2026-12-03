import * as ConfigParts from "@sortie/core/ConfigParts";
import * as Config from "effect/Config";
import type * as Redacted from "effect/Redacted";

export interface GitHubSettings {
  readonly appId: string;
  readonly appSlug: string;
  /** PKCS#8 PEM (`openssl pkcs8 -topk8 -nocrypt -in app.pem`). */
  readonly privateKey: Redacted.Redacted<string>;
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted<string>;
  /** REST base, e.g. https://api.github.com */
  readonly apiUrl: string;
  /** Web base for OAuth, e.g. https://github.com */
  readonly webUrl: string;
  /** Git smart-HTTP base, e.g. https://github.com */
  readonly gitUrl: string;
}

/** The GitHub App. Always required. */
export const GitHubAppConfig: Config.Config<GitHubSettings> = Config.all({
  appId: ConfigParts.required("GITHUB_APP_ID"),
  appSlug: ConfigParts.required("GITHUB_APP_SLUG"),
  privateKey: ConfigParts.secret("GITHUB_APP_PRIVATE_KEY"),
  clientId: ConfigParts.required("GITHUB_CLIENT_ID"),
  clientSecret: ConfigParts.secret("GITHUB_CLIENT_SECRET"),
  apiUrl: ConfigParts.url("GITHUB_API_URL", "https://api.github.com"),
  webUrl: ConfigParts.url("GITHUB_WEB_URL", "https://github.com"),
  gitUrl: ConfigParts.url("GITHUB_GIT_URL", "https://github.com"),
});
