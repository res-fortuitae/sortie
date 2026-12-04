/**
 * Every runtime setting in one place. Alchemy resolves each `Config` at plan
 * time (from `.env` locally) and binds it onto the Worker, so the same values
 * are readable from the Worker and from every Durable Object.
 *
 * Upstream URLs are configurable so `alchemy dev` can point them at the local
 * fakes in `apps/fakes` instead of the real Linear / GitHub / Anthropic.
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const Limits = {
  /** Session lifetime per sandbox (the DO deadline; Boat's `autoStop` adds a grace). */
  maxSessionSeconds: 4 * 60 * 60,
  /** Fail a session whose sandbox does not become ready within this window. */
  provisionTimeoutSeconds: 5 * 60,
  maxBudgetUsd: 20,
  maxTurns: 200,
  maxConcurrentSessionsPerTenant: 3,
  /** Between work-in-progress pushes. */
  checkpointSeconds: 5 * 60,
  maxTurnSeconds: 60 * 60,
  /** Largest rescue upload. */
  maxRescueBytes: 25 * 1024 * 1024,
  /** Largest git push the proxy will buffer and inspect. */
  maxPushBytes: 95 * 1024 * 1024,
} as const;

const url = (name: string, fallback: string) =>
  Config.String(name).pipe(Config.withDefault(fallback));

/** A variable set to the empty string counts as unset. */
const text = (name: string): Config.Config<Option.Option<string>> =>
  Config.String(name).pipe(
    Config.option,
    Config.map(Option.filter((value) => value.trim().length > 0)),
  );

const secret = (name: string) => Config.Redacted(name);

/** Comma-separated ids; unset is empty. */
const list = (name: string): Config.Config<ReadonlyArray<string>> =>
  text(name).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item.length > 0),
      }),
    ),
  );

/** A secret variable holding a JSON document. */
const secretJson = <T>(name: string, codec: Schema.ConstraintCodec<T, unknown>): Config.Config<Option.Option<T>> =>
  text(name).pipe(
    Config.flatMap(
      Option.match({
        onNone: () => Config.succeed(Option.none<T>()),
        onSome: () => Config.schema(Schema.fromJsonString(codec), name).pipe(Config.map(Option.some)),
      }),
    ),
  );

/**
 * An integration's settings: `None` when none of `names` is set (the
 * integration is disabled), otherwise all of `config` must resolve, so a
 * half-configured integration fails the deploy instead of vanishing.
 */
const whenConfigured = <A>(names: ReadonlyArray<string>, config: Config.Config<A>): Config.Config<Option.Option<A>> =>
  Config.all(names.map(text)).pipe(
    Config.flatMap((values) =>
      values.some(Option.isSome) ? config.pipe(Config.map(Option.some)) : Config.succeed(Option.none<A>()),
    ),
  );

export interface LinearSettings {
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted<string>;
  readonly webhookSecret: Redacted.Redacted<string>;
  readonly apiUrl: string;
  readonly authorizeUrl: string;
}

export interface SlackSettings {
  readonly botToken: Redacted.Redacted<string>;
  readonly signingSecret: Redacted.Redacted<string>;
  readonly apiUrl: string;
}

/** The GitHub trigger integration; the GitHub App itself is `Settings.github`. */
export interface GitHubTriggerSettings {
  readonly webhookSecret: Redacted.Redacted<string>;
}

export interface HttpKey {
  /** `x-sortie-key-id`. */
  readonly id: string;
  readonly secret: Redacted.Redacted<string>;
}

export interface HttpSettings {
  /** Live signing keys; the first one signs callbacks. Never empty. */
  readonly keys: readonly [HttpKey, ...ReadonlyArray<HttpKey>];
  /** Hosts callbacks may be posted to; empty allows none. */
  readonly callbackHosts: ReadonlyArray<string>;
  /** Longest chain of sessions requesting sessions. */
  readonly maxDepth: number;
}

/** Platform-native ids only: never logins, names or emails. */
export interface OwnerSettings {
  readonly linear: { readonly organizationIds: ReadonlyArray<string>; readonly userIds: ReadonlyArray<string> };
  readonly slack: { readonly teamIds: ReadonlyArray<string>; readonly userIds: ReadonlyArray<string> };
  readonly github: {
    readonly userIds: ReadonlyArray<string>;
    readonly repositoryIds: ReadonlyArray<string>;
    readonly installationIds: ReadonlyArray<string>;
  };
  readonly http: { readonly userIds: ReadonlyArray<string> };
}

/** Key id used for `HTTP_INTEGRATION_SECRET`. */
export const DEFAULT_HTTP_KEY_ID = "default";

export const DEFAULT_MAX_DEPTH = 3;
/** No setting allows a longer chain. */
export const MAX_DEPTH = 10;

const Depth = Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: MAX_DEPTH }));

/** In order of preference: the first one signs callbacks. */
const HttpKeys = Schema.Array(
  Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)),
    secret: Schema.RedactedFromValue(Schema.NonEmptyString),
  }),
);

const linear: Config.Config<Option.Option<LinearSettings>> = whenConfigured(
  ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET", "LINEAR_WEBHOOK_SECRET"],
  Config.all({
    clientId: Config.NonEmptyString("LINEAR_CLIENT_ID"),
    clientSecret: secret("LINEAR_CLIENT_SECRET"),
    webhookSecret: secret("LINEAR_WEBHOOK_SECRET"),
    apiUrl: url("LINEAR_API_URL", "https://api.linear.app"),
    authorizeUrl: url("LINEAR_AUTHORIZE_URL", "https://linear.app/oauth/authorize"),
  }),
);

const slack: Config.Config<Option.Option<SlackSettings>> = whenConfigured(
  ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET"],
  Config.all({
    botToken: secret("SLACK_BOT_TOKEN"),
    signingSecret: secret("SLACK_SIGNING_SECRET"),
    apiUrl: url("SLACK_API_URL", "https://slack.com/api"),
  }),
);

const githubTrigger: Config.Config<Option.Option<GitHubTriggerSettings>> = whenConfigured(
  ["GITHUB_WEBHOOK_SECRET"],
  Config.all({ webhookSecret: secret("GITHUB_WEBHOOK_SECRET") }),
);

const http: Config.Config<Option.Option<HttpSettings>> = Config.all({
  single: whenConfigured(["HTTP_INTEGRATION_SECRET"], secret("HTTP_INTEGRATION_SECRET")),
  keys: secretJson("HTTP_API_KEYS", HttpKeys),
  callbackHosts: list("HTTP_CALLBACK_HOSTS"),
  maxDepth: Config.schema(Depth, "HTTP_MAX_DEPTH").pipe(Config.withDefault(DEFAULT_MAX_DEPTH)),
}).pipe(
  Config.map(({ single, keys, callbackHosts, maxDepth }) => {
    const [first, ...rest]: ReadonlyArray<HttpKey> = [
      ...Option.getOrElse(keys, () => []),
      ...Option.toArray(single).map((value) => ({ id: DEFAULT_HTTP_KEY_ID, secret: value })),
    ];
    return first === undefined ? Option.none() : Option.some({ keys: [first, ...rest], callbackHosts, maxDepth } satisfies HttpSettings);
  }),
);

const owner: Config.Config<OwnerSettings> = Config.all({
  linear: Config.all({ organizationIds: list("OWNER_LINEAR_ORGANIZATION_IDS"), userIds: list("OWNER_LINEAR_USER_IDS") }),
  slack: Config.all({ teamIds: list("OWNER_SLACK_TEAM_IDS"), userIds: list("OWNER_SLACK_USER_IDS") }),
  github: Config.all({
    userIds: list("OWNER_GITHUB_USER_IDS"),
    repositoryIds: list("OWNER_GITHUB_REPOSITORY_IDS"),
    installationIds: list("OWNER_GITHUB_INSTALLATION_IDS"),
  }),
  http: Config.all({ userIds: list("OWNER_HTTP_USER_IDS") }),
});

export const SettingsConfig = Config.all({
  encryptionKey: Config.Redacted("ENCRYPTION_KEY"),
  publicUrl: Config.String("PUBLIC_URL").pipe(Config.option),
  /**
   * Origin the sandbox uses to reach the Worker (control WebSocket, git and
   * LLM proxies). Boat sandboxes run in the cloud, so under `alchemy dev`
   * this must be a public URL tunnelled to the local Worker (for example
   * `cloudflared tunnel --url http://localhost:1337`). Defaults to the
   * origin the webhook arrived on.
   */
  vmPublicUrl: Config.String("VM_PUBLIC_URL").pipe(Config.option),

  linear,
  slack,
  githubTrigger,
  http,
  /** Who may start, prompt and stop sessions (see `TriggerAllowlist`). */
  owner,

  github: Config.all({
    appId: Config.String("GITHUB_APP_ID"),
    appSlug: Config.String("GITHUB_APP_SLUG"),
    /** PKCS#8 PEM (`openssl pkcs8 -topk8 -nocrypt -in app.pem`). */
    privateKey: Config.Redacted("GITHUB_APP_PRIVATE_KEY"),
    clientId: Config.String("GITHUB_CLIENT_ID"),
    clientSecret: Config.Redacted("GITHUB_CLIENT_SECRET"),
    apiUrl: url("GITHUB_API_URL", "https://api.github.com"),
    webUrl: url("GITHUB_WEB_URL", "https://github.com"),
    gitUrl: url("GITHUB_GIT_URL", "https://github.com"),
  }),

  claude: Config.all({
    /** Bootstrap subscription token (`claude setup-token`); the vault's stored one wins. */
    oauthToken: whenConfigured(["CLAUDE_CODE_OAUTH_TOKEN"], secret("CLAUDE_CODE_OAUTH_TOKEN")),
  }),

  mcp: Config.all({
    /** `MCP_SECRETS`: JSON object of secret name → bearer token for the MCP registry. */
    secrets: secretJson(
      "MCP_SECRETS",
      Schema.Record(Schema.String, Schema.RedactedFromValue(Schema.NonEmptyString)),
    ).pipe(Config.map(Option.getOrElse((): Readonly<Record<string, Redacted.Redacted<string>>> => ({})))),
  }),

  boat: Config.all({
    /** Boat environment session sandboxes attach to (it carries the network policy). */
    environment: text("BOAT_ENVIRONMENT"),
  }),

  /** Opens `/admin` (HTTP Basic, any user name). Unset: the page does not exist. */
  adminPassword: whenConfigured(["ADMIN_PASSWORD"], secret("ADMIN_PASSWORD")),

  /** Optional cap on every session's VM lifetime (seconds). */
  limitOverrides: Config.all({
    maxSessionSeconds: Config.Int("SESSION_MAX_SECONDS").pipe(Config.option),
  }),

  anthropic: Config.all({
    apiUrl: url("ANTHROPIC_API_URL", "https://api.anthropic.com"),
  }),
});

export type Settings = Config.Success<typeof SettingsConfig>;

/** Read settings in a Worker / DO construction phase. */
export const loadSettings: Effect.Effect<Settings> = Effect.gen(function* () {
  return yield* SettingsConfig;
}).pipe(Effect.orDie);
