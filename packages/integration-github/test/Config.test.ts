import { expect, test } from "bun:test";
import type * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { GitHubTriggerConfig } from "../src/index.ts";

const load = <A>(config: Config.Config<A>, env: Record<string, string>) =>
  Effect.runPromise(Effect.result(config.parse(ConfigProvider.fromEnv({ env }))));

test("disabled without a secret, blank included", async () => {
  for (const env of [{}, { GITHUB_WEBHOOK_SECRET: " " }]) {
    expect(await load(GitHubTriggerConfig, env)).toMatchObject({ _tag: "Success", success: { _tag: "None" } });
  }
  expect(await load(GitHubTriggerConfig, { GITHUB_WEBHOOK_SECRET: "s" })).toMatchObject({ success: { _tag: "Some" } });
});
