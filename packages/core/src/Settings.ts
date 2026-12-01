/**
 * Every runtime setting in one place. Alchemy resolves each `Config` at plan
 * time (from `.env` locally) and binds it onto the Worker, so the same values
 * are readable from the Worker and from every Durable Object.
 *
 * Upstream URLs are configurable so `alchemy dev` can point them at the local
 * fakes in `dev/fakes.ts` instead of the real Linear / GitHub / Anthropic.
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export const Limits = {
  /** Session lifetime per sandbox (the DO deadline; Boat's `autoStop` adds a grace). */
  maxSessionSeconds: 4 * 60 * 60,
  /** Delete the sandbox after this long without runner activity or prompts. */
  idleSeconds: 30 * 60,
  /** Fail a session whose sandbox does not become ready within this window. */
  provisionTimeoutSeconds: 5 * 60,
  maxBudgetUsd: 20,
  maxTurns: 200,
  maxConcurrentSessionsPerTenant: 3,
  /** Largest git push the proxy will buffer and inspect. */
  maxPushBytes: 95 * 1024 * 1024,
} as const;

const url = (name: string, fallback: string) =>
  Config.String(name).pipe(Config.withDefault(fallback));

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

  linear: Config.all({
    clientId: Config.String("LINEAR_CLIENT_ID"),
    clientSecret: Config.Redacted("LINEAR_CLIENT_SECRET"),
    webhookSecret: Config.Redacted("LINEAR_WEBHOOK_SECRET"),
    apiUrl: url("LINEAR_API_URL", "https://api.linear.app"),
    authorizeUrl: url("LINEAR_AUTHORIZE_URL", "https://linear.app/oauth/authorize"),
  }),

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

  http: Config.all({
    secret: Config.Redacted("HTTP_INTEGRATION_SECRET"),
  }),

  /**
   * Optional caps on every environment's session limits (seconds). Unset in
   * normal use; the local e2e test shortens them to exercise idle/deadline
   * cleanup without waiting 30 minutes.
   */
  limitOverrides: Config.all({
    idleSeconds: Config.Int("SESSION_IDLE_SECONDS").pipe(Config.option),
    maxSessionSeconds: Config.Int("SESSION_MAX_SECONDS").pipe(Config.option),
    /** Inbound keepalive period cap (never above the 5-minute default or maxIdle/3). */
    keepaliveSeconds: Config.Int("SESSION_KEEPALIVE_SECONDS").pipe(Config.option),
  }),

  anthropic: Config.all({
    apiUrl: url("ANTHROPIC_API_URL", "https://api.anthropic.com"),
    model: url("AGENT_MODEL", "claude-opus-5-5"),
  }),
});

export type Settings = Config.Success<typeof SettingsConfig>;

/** Read settings in a Worker / DO construction phase. */
export const loadSettings: Effect.Effect<Settings> = Effect.gen(function* () {
  return yield* SettingsConfig;
}).pipe(Effect.orDie);
