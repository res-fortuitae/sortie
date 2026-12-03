import { expect, test } from "bun:test";
import type * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { LinearConfig } from "../src/index.ts";

const load = <A>(config: Config.Config<A>, env: Record<string, string>) =>
  Effect.runPromise(Effect.result(config.parse(ConfigProvider.fromEnv({ env }))));

const full = { LINEAR_CLIENT_ID: "id", LINEAR_CLIENT_SECRET: "s", LINEAR_WEBHOOK_SECRET: "w", LINEAR_API_URL: "" };

test("disabled when nothing is set, blanks included", async () => {
  for (const env of [{}, { LINEAR_CLIENT_SECRET: " " }]) {
    expect(await load(LinearConfig, env)).toMatchObject({ _tag: "Success", success: { _tag: "None" } });
  }
});

test("configured", async () => {
  expect(await load(LinearConfig, full)).toMatchObject({ success: { _tag: "Some", value: { clientId: "id", apiUrl: "https://api.linear.app" } } });
});

test("half configured fails instead of vanishing", async () => {
  expect((await load(LinearConfig, { ...full, LINEAR_CLIENT_SECRET: "" }))._tag).toBe("Failure");
});
