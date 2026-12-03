/**
 * Start every fake: `bun run apps/fakes/src/main.ts`.
 *
 * Env: FAKE_LINEAR_PORT (4101), FAKE_GITHUB_PORT (4102), FAKE_ANTHROPIC_PORT (4103), FAKE_SLACK_PORT (4104),
 * FAKE_DATA_DIR (<repo>/.fakes), FAKE_HOST (bind, 0.0.0.0),
 * FAKE_ANTHROPIC_MODE (scripted | passthrough), ANTHROPIC_API_KEY (passthrough only),
 * FAKE_LINEAR_ORG_ID (org_fake).
 */
import { resolve } from "node:path";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as ConfigParts from "@sortie/core/ConfigParts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AnthropicFake, DEFAULT_ANTHROPIC_PORT, layerAnthropicFake } from "./fake-anthropic.ts";
import { DEFAULT_GITHUB_PORT, GitHubFake, layerGitHubFake } from "./fake-github.ts";
import { DEFAULT_LINEAR_PORT, layerLinearFake, LinearFake } from "./fake-linear.ts";
import { DEFAULT_SLACK_PORT, layerSlackFake, SlackFake } from "./fake-slack.ts";
import { listen } from "./http.ts";

const port = (name: string, fallback: number) => Config.Port(name).pipe(Config.withDefault(fallback));

const FakesConfig = Config.all({
  hostname: ConfigParts.url("FAKE_HOST", "0.0.0.0"),
  dataDir: ConfigParts.url("FAKE_DATA_DIR", resolve(import.meta.dir, "../../../.fakes")).pipe(Config.map((dir) => resolve(dir))),
  linearPort: port("FAKE_LINEAR_PORT", DEFAULT_LINEAR_PORT),
  githubPort: port("FAKE_GITHUB_PORT", DEFAULT_GITHUB_PORT),
  anthropicPort: port("FAKE_ANTHROPIC_PORT", DEFAULT_ANTHROPIC_PORT),
  slackPort: port("FAKE_SLACK_PORT", DEFAULT_SLACK_PORT),
  mode: Config.schema(Schema.Literals(["scripted", "passthrough"]), "FAKE_ANTHROPIC_MODE").pipe(
    Config.withDefault("scripted" as const),
  ),
  apiKey: ConfigParts.whenConfigured(["ANTHROPIC_API_KEY"], ConfigParts.secret("ANTHROPIC_API_KEY")),
  organizationId: ConfigParts.text("FAKE_LINEAR_ORG_ID"),
});

const main = Effect.gen(function* () {
  const config = yield* FakesConfig;
  const { hostname, mode } = config;
  const servers = Effect.gen(function* () {
    const linear = yield* listen((yield* LinearFake).app, { hostname, port: config.linearPort }, DEFAULT_LINEAR_PORT);
    const github = yield* listen((yield* GitHubFake).app, { hostname, port: config.githubPort }, DEFAULT_GITHUB_PORT);
    const anthropic = yield* listen((yield* AnthropicFake).app, { hostname, port: config.anthropicPort }, DEFAULT_ANTHROPIC_PORT);
    const slack = yield* listen((yield* SlackFake).app, { hostname, port: config.slackPort }, DEFAULT_SLACK_PORT);
    yield* Effect.logInfo(`fake linear     ${linear.url}   (LINEAR_API_URL=${linear.url}, LINEAR_AUTHORIZE_URL=${linear.url}/oauth/authorize)`);
    yield* Effect.logInfo(`fake github     ${github.url}   (GITHUB_API_URL=GITHUB_WEB_URL=GITHUB_GIT_URL=${github.url}; repos in ${config.dataDir}/git)`);
    yield* Effect.logInfo(`fake anthropic  ${anthropic.url}   (ANTHROPIC_API_URL=${anthropic.url}, mode=${mode})`);
    yield* Effect.logInfo(`fake slack      ${slack.url}   (SLACK_API_URL=${slack.url}/api)`);
    return yield* Effect.never;
  });
  return yield* servers.pipe(
    Effect.provide(
      Layer.mergeAll(
        layerLinearFake(Option.isSome(config.organizationId) ? { organizationId: config.organizationId.value } : {}),
        layerGitHubFake({ dataDir: config.dataDir }),
        layerAnthropicFake({ mode, ...(Option.isSome(config.apiKey) ? { apiKey: config.apiKey.value } : {}) }).pipe(
          Layer.provide(FetchHttpClient.layer),
        ),
        layerSlackFake(),
      ),
    ),
    Effect.scoped,
  );
});

BunRuntime.runMain(main);
