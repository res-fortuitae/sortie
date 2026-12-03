import { expect, test } from "bun:test";
import type * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { SlackConfig } from "../src/index.ts";

const load = <A>(config: Config.Config<A>, env: Record<string, string>) =>
  Effect.runPromise(Effect.result(config.parse(ConfigProvider.fromEnv({ env }))));

const full = { SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "s", SLACK_API_URL: "" };

test("disabled when nothing is set, blanks included", async () => {
  for (const env of [{}, { SLACK_SIGNING_SECRET: " " }]) {
    expect(await load(SlackConfig, env)).toMatchObject({ _tag: "Success", success: { _tag: "None" } });
  }
});

test("configured", async () => {
  expect(await load(SlackConfig, full)).toMatchObject({ success: { _tag: "Some", value: { apiUrl: "https://slack.com/api" } } });
});

test("half configured fails instead of vanishing", async () => {
  expect((await load(SlackConfig, { ...full, SLACK_SIGNING_SECRET: "" }))._tag).toBe("Failure");
});
