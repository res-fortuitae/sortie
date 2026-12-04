import { describe, expect, test } from "bun:test";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { SettingsConfig } from "../src/index.ts";

const required = {
  ENCRYPTION_KEY: "e",
  GITHUB_APP_ID: "1",
  GITHUB_APP_SLUG: "sortie",
  GITHUB_APP_PRIVATE_KEY: "pem",
  GITHUB_CLIENT_ID: "id",
  GITHUB_CLIENT_SECRET: "s",
};

const load = (env: Record<string, string> = {}) =>
  Effect.runPromise(
    Effect.result(SettingsConfig.parse(ConfigProvider.fromEnv({ env: { ...required, ...env } }))),
  );

const loadOk = async (env?: Record<string, string>) => {
  const result = await load(env);
  if (result._tag === "Failure") throw new Error(String(result.failure));
  return result.success;
};

describe("SettingsConfig", () => {
  test("every integration is disabled when unconfigured, blank included", async () => {
    for (const env of [{}, { LINEAR_CLIENT_ID: "", SLACK_BOT_TOKEN: "", HTTP_API_KEYS: "", CLAUDE_CODE_OAUTH_TOKEN: "" }]) {
      const settings = await loadOk(env);
      expect([settings.linear, settings.slack, settings.githubTrigger, settings.http].every((o) => Option.isNone<unknown>(o))).toBe(true);
      expect(Option.isNone(settings.claude.oauthToken)).toBe(true);
      expect(settings.owner.slack.userIds).toEqual([]);
      expect(settings.mcp.secrets).toEqual({});
    }
  });

  test("a half-configured integration fails instead of vanishing", async () => {
    expect((await load({ LINEAR_CLIENT_ID: "x" }))._tag).toBe("Failure");
    expect((await load({ SLACK_SIGNING_SECRET: "x" }))._tag).toBe("Failure");
    expect((await load({ HTTP_API_KEYS: "not json" }))._tag).toBe("Failure");
    expect((await load({ MCP_SECRETS: '{"linear": 1}' }))._tag).toBe("Failure");
  });

  test("HTTP keys keep their order and end with the single-secret key", async () => {
    const settings = await loadOk({
      HTTP_API_KEYS: '[{"id":"9","secret":"nine"},{"id":"1","secret":"one"}]',
      HTTP_INTEGRATION_SECRET: "old",
      HTTP_CALLBACK_HOSTS: "board.example, other.example,",
    });
    const http = Option.getOrThrow(settings.http);
    expect(http.keys.map((key) => [key.id, Redacted.value(key.secret)])).toEqual([
      ["9", "nine"],
      ["1", "one"],
      ["default", "old"],
    ]);
    expect(http.callbackHosts).toEqual(["board.example", "other.example"]);
  });

  test("secrets do not print", async () => {
    const settings = await loadOk({
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-secret",
      MCP_SECRETS: '{"linear":"mcp-secret"}',
      OWNER_GITHUB_USER_IDS: "42",
    });
    expect(Redacted.value(Option.getOrThrow(settings.claude.oauthToken))).toBe("sk-ant-oat-secret");
    expect(settings.owner.github.userIds).toEqual(["42"]);
    expect(Bun.inspect(settings, { depth: 10 })).not.toMatch(/sk-ant-oat-secret|mcp-secret/);
  });
});
