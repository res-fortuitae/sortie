import { describe, expect, test } from "bun:test";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { SettingsConfig } from "../src/Settings.ts";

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

  test("a blank variable is an unset one, whatever provides it", async () => {
    // A Worker's bindings keep empty strings.
    const given = { ...required, PUBLIC_URL: "", VM_PUBLIC_URL: " ", ANTHROPIC_API_URL: "", GITHUB_API_URL: "", SESSION_MAX_SECONDS: "" };
    const parse = (env: Record<string, string>) =>
      Effect.runPromise(Effect.result(SettingsConfig.parse(ConfigProvider.fromUnknown(env))));
    const settings = Option.getOrThrow(Result.getSuccess(await parse(given)));
    expect([settings.publicUrl, settings.vmPublicUrl].every((o) => Option.isNone(o))).toBe(true);
    expect(Option.isNone(settings.limitOverrides.maxSessionSeconds)).toBe(true);
    expect([settings.anthropic.apiUrl, settings.github.apiUrl]).toEqual(["https://api.anthropic.com", "https://api.github.com"]);
    for (const name of ["ENCRYPTION_KEY", "GITHUB_APP_PRIVATE_KEY"]) {
      for (const blank of ["", "  "]) expect((await parse({ ...required, [name]: blank }))._tag).toBe("Failure");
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
