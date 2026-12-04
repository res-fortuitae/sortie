import { expect, test } from "bun:test";
import manifest from "../manifest.json" with { type: "json" };
import { COMMAND, EVENT_SCOPES, METHOD_SCOPES } from "../src/index.ts";

test("subscribes to exactly the events the code decodes", () => {
  expect([...manifest.settings.event_subscriptions.bot_events].sort()).toEqual(Object.keys(EVENT_SCOPES).sort());
});

test("asks for exactly the scopes the code uses", () => {
  const used = new Set<string>([
    ...Object.values(EVENT_SCOPES).flat(),
    ...Object.values(METHOD_SCOPES).flat(),
    "commands",
    // Added by Slack to every app declared as an agent (`agent_view`).
    "assistant:write",
  ]);
  expect([...manifest.oauth_config.scopes.bot].sort()).toEqual([...used].sort());
});

test("declares the command, the agent surface and interactivity on one URL", () => {
  const [command, ...others] = manifest.features.slash_commands;
  expect(others).toEqual([]);
  expect(command).toMatchObject({ command: COMMAND, should_escape: true });
  expect(manifest.features.agent_view.agent_description.length).toBeLessThanOrEqual(300);
  expect(manifest.features.app_home.messages_tab_enabled).toBe(true);
  const urls = [command?.url, manifest.settings.event_subscriptions.request_url, manifest.settings.interactivity.request_url];
  expect(new Set(urls).size).toBe(1);
  expect(urls[0]).toEndWith("/hooks/slack");
});
