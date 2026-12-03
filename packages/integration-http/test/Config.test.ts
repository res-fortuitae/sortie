import { expect, test } from "bun:test";
import type * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { DEFAULT_HTTP_KEY_ID, DEFAULT_MAX_DEPTH, HttpConfig } from "../src/index.ts";

const load = <A>(config: Config.Config<A>, env: Record<string, string>) =>
  Effect.runPromise(Effect.result(config.parse(ConfigProvider.fromEnv({ env }))));

test("closed without a key", async () => {
  for (const env of [{}, { HTTP_API_KEYS: "", HTTP_INTEGRATION_SECRET: " ", HTTP_CALLBACK_HOSTS: "board.example" }]) {
    expect(await load(HttpConfig, env)).toMatchObject({ _tag: "Success", success: { _tag: "None" } });
  }
});

test("listed keys come before the single one", async () => {
  const env = {
    HTTP_API_KEYS: '[{"id":"cli","secret":"a"},{"id":"board","secret":"b"}]',
    HTTP_INTEGRATION_SECRET: "c",
    HTTP_CALLBACK_HOSTS: "board.example, other.example",
    HTTP_MAX_DEPTH: "",
  };
  expect(await load(HttpConfig, env)).toMatchObject({
    success: {
      value: {
        keys: [{ id: "cli" }, { id: "board" }, { id: DEFAULT_HTTP_KEY_ID }],
        callbackHosts: ["board.example", "other.example"],
        maxDepth: DEFAULT_MAX_DEPTH,
      },
    },
  });
});

test("bad keys and depths fail", async () => {
  const bad = [{ HTTP_API_KEYS: "[1]" }, { HTTP_API_KEYS: "nope" }, { HTTP_API_KEYS: '[{"id":"a b","secret":"x"}]' }, { HTTP_MAX_DEPTH: "11" }, { HTTP_MAX_DEPTH: "x" }];
  for (const env of bad) expect((await load(HttpConfig, { HTTP_INTEGRATION_SECRET: "s", ...env }))._tag).toBe("Failure");
});
