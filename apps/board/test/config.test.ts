import { describe, expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import { parseConfig } from "../src/Config.ts";

const base = {
  BOARD_DATABASE_URL: "postgres://board:hunter2@127.0.0.1:5438/board",
  BOARD_LISTENER_SECRET: "l".repeat(40),
  BOARD_SORTIE_HTTP_KEY_SECRET: "k".repeat(40),
  BOARD_SORTIE_KEY_ID: "board",
  BOARD_SORTIE_URL: "https://sortie.example.workers.dev",
  BOARD_PUBLIC_URL: "https://bridge.example.com",
  BOARD_PRIVATE_URL: "https://box.tailnet.ts.net",
  BOARD_OWNER_LOGIN: "Owner@Example.com",
  BOARD_DIRECTORY: "/var/lib/board",
};

describe("runtime configuration", () => {
  test("accepts the documented variables and derives the owner identity from the login", () => {
    const parsed = parseConfig({ ...base, BOARD_DEFAULT_REPOSITORY: "res-fortuitae/sortie-demo", BOARD_OWNER_ACTORS: "slack:user:UOWNER", BOARD_RESEARCH_HUGO_AGENT: "hugo-research" });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed));
    const { config } = parsed;
    expect(config.ownerLogin).toBe("owner@example.com");
    expect(config.ownerActor).toBe("tailscale:user:owner@example.com");
    expect([...config.ownerActors]).toEqual(["tailscale:user:owner@example.com", "slack:user:UOWNER"]);
    expect(config.privateHost).toBe("box.tailnet.ts.net");
    expect(config.privatePort).toBe(4100);
    expect(config.publicPort).toBe(4200);
    expect(config.intakeChannel).toBe("features");
    expect(config.researchPlannerAgent).toBe("planner-research");
    expect(config.slack).toBeNull();
    expect(Redacted.value(config.coordinatorDatabaseUrl)).toBe(base.BOARD_DATABASE_URL);
  });

  test("reports names, never values, for missing and invalid settings", () => {
    const parsed = parseConfig({ ...base, BOARD_LISTENER_SECRET: "short", BOARD_SORTIE_URL: "http://insecure.example.com", BOARD_OWNER_LOGIN: "not a login", BOARD_DIRECTORY: undefined });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.missing).toEqual(["BOARD_DIRECTORY"]);
    expect(parsed.invalid).toEqual(expect.arrayContaining(["BOARD_LISTENER_SECRET", "BOARD_SORTIE_URL", "BOARD_OWNER_LOGIN"]));
    expect(JSON.stringify(parsed)).not.toContain("short");
    expect(JSON.stringify(parsed)).not.toContain("hunter2");
  });

  test("refuses writer-capable research agents and mixed-up ports", () => {
    for (const extra of [{ BOARD_RESEARCH_HUGO_AGENT: "hugo" }, { BOARD_RESEARCH_PLANNER_AGENT: "planner" }, { BOARD_PUBLIC_PORT: "4100" }, { BOARD_PRIVATE_PORT: "70000" }]) {
      expect(parseConfig({ ...base, ...extra }).ok).toBe(false);
    }
  });

  test("Slack is all or nothing and needs allowlists", () => {
    const partial = parseConfig({ ...base, BOARD_SLACK_SIGNING_SECRET: "x".repeat(32) });
    expect(partial.ok).toBe(false);
    if (!partial.ok) expect(partial.missing).toEqual(["BOARD_SLACK_BOT_TOKEN", "BOARD_SLACK_TEAM_IDS", "BOARD_SLACK_OWNER_USER_IDS"]);
    const full = parseConfig({ ...base, BOARD_SLACK_SIGNING_SECRET: "x".repeat(32), BOARD_SLACK_BOT_TOKEN: "xoxb-token", BOARD_SLACK_TEAM_IDS: "T012345", BOARD_SLACK_OWNER_USER_IDS: "U012345, U067890" });
    if (!full.ok) throw new Error(JSON.stringify(full));
    expect([...full.config.slack!.ownerUserIds]).toEqual(["U012345", "U067890"]);
    expect(parseConfig({ ...base, BOARD_SLACK_SIGNING_SECRET: "x", BOARD_SLACK_BOT_TOKEN: "y", BOARD_SLACK_TEAM_IDS: "bad", BOARD_SLACK_OWNER_USER_IDS: "U012345" }).ok).toBe(false);
  });
});

 test("dispatch defaults have no cap on concurrent sessions or daily dispatches", () => {
  const parsed = parseConfig(base);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed));
  expect(parsed.config.maxActiveSessions).toBe(0);
  expect(parsed.config.maxDispatchesPerDay).toBe(0);
  expect(parseConfig({ ...base, BOARD_MAX_DISPATCHES_PER_DAY: "-1" }).ok).toBe(false);
  const capped = parseConfig({ ...base, BOARD_MAX_DISPATCHES_PER_DAY: "100" });
  if (!capped.ok) throw new Error(JSON.stringify(capped));
  expect(capped.config.maxDispatchesPerDay).toBe(100);
 });
