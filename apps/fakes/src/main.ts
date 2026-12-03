/**
 * Start every fake: `bun run apps/fakes/src/main.ts`.
 *
 * Env: FAKE_LINEAR_PORT (4101), FAKE_GITHUB_PORT (4102), FAKE_ANTHROPIC_PORT (4103), FAKE_SLACK_PORT (4104),
 * FAKE_DATA_DIR (<repo>/.fakes), FAKE_HOST (bind, 0.0.0.0),
 * FAKE_ANTHROPIC_MODE (scripted | passthrough), ANTHROPIC_API_KEY (passthrough only),
 * FAKE_LINEAR_ORG_ID (org_fake).
 */
import { resolve } from "node:path";
import { startFakeAnthropic, type FakeAnthropicMode } from "./fake-anthropic.ts";
import { startFakeGitHub } from "./fake-github.ts";
import { startFakeLinear } from "./fake-linear.ts";
import { startFakeSlack } from "./fake-slack.ts";

const env = (name: string): string | undefined => process.env[name] || undefined;
const port = (name: string, fallback: number) => {
  const value = Number(env(name) ?? fallback);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a port number`);
  return value;
};

const hostname = env("FAKE_HOST") ?? "0.0.0.0";
const dataDir = resolve(env("FAKE_DATA_DIR") ?? resolve(import.meta.dir, "../../../.fakes"));
const mode = (env("FAKE_ANTHROPIC_MODE") ?? "scripted") as FakeAnthropicMode;
if (mode !== "scripted" && mode !== "passthrough") throw new Error("FAKE_ANTHROPIC_MODE must be scripted or passthrough");

const linear = startFakeLinear({
  port: port("FAKE_LINEAR_PORT", 4101),
  hostname,
  ...(env("FAKE_LINEAR_ORG_ID") ? { organizationId: env("FAKE_LINEAR_ORG_ID")! } : {}),
});
const github = startFakeGitHub({ port: port("FAKE_GITHUB_PORT", 4102), hostname, dataDir });
const anthropic = startFakeAnthropic({ port: port("FAKE_ANTHROPIC_PORT", 4103), hostname, mode });
const slack = startFakeSlack({ port: port("FAKE_SLACK_PORT", 4104), hostname });
await github.ready;

console.log(`fake linear     ${linear.url}   (LINEAR_API_URL=${linear.url}, LINEAR_AUTHORIZE_URL=${linear.url}/oauth/authorize)`);
console.log(`fake github     ${github.url}   (GITHUB_API_URL=GITHUB_WEB_URL=GITHUB_GIT_URL=${github.url}; repos in ${github.state.gitRoot})`);
console.log(`fake anthropic  ${anthropic.url}   (ANTHROPIC_API_URL=${anthropic.url}, mode=${mode})`);
console.log(`fake slack      ${slack.url}   (SLACK_API_URL=${slack.url}/api)`);

const shutdown = async () => {
  await Promise.all([linear.stop(), github.stop(), anthropic.stop(), slack.stop()]);
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
