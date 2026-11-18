import { Limits } from "@lca/core";
import { describe, expect, test } from "bun:test";
import {
  accrueCost,
  branchName,
  buildStartRequest,
  dueTimer,
  effectiveLimits,
  gitIdentity,
  initialPrompt,
  nextAlarmAt,
  QUEUED_KICK_MS,
  STOP_GRACE_MS,
  timers,
  toWebSocketOrigin,
  vmUrls,
  withPullRequest,
} from "../src/SessionModel.ts";
import { makeRecord, T0 } from "./fixtures.ts";

const MIN = 60_000;

describe("branchName", () => {
  test("uses the lowercased identifier", () => {
    expect(branchName({ title: "t", body: "b", identifier: "ENG-42" }, "x")).toBe("agent/eng-42");
  });
  test("falls back to a short session id", () => {
    expect(branchName({ title: "t", body: "b" }, "9f1c2d3e-aaaa-bbbb")).toBe("agent/9f1c2d3e");
  });
  test("sanitizes odd identifiers", () => {
    expect(branchName({ title: "t", body: "b", identifier: " Feat: Ünï/..x " }, "s")).toBe("agent/feat-n-.x");
  });
});

describe("effectiveLimits", () => {
  test("environment limits override defaults but never exceed the hard cap", () => {
    const limits = effectiveLimits({ idleSeconds: 60, maxSessionSeconds: 99 * 3600, maxBudgetUsd: 5 });
    expect(limits.idleSeconds).toBe(60);
    expect(limits.maxBudgetUsd).toBe(5);
    expect(limits.maxSessionSeconds).toBe(Limits.maxSessionSeconds);
    expect(limits.maxTurns).toBe(Limits.maxTurns);
  });

  test("deployment caps (SESSION_IDLE_SECONDS / SESSION_MAX_SECONDS) only ever shorten", () => {
    const capped = effectiveLimits({ idleSeconds: 600, maxSessionSeconds: 3600 }, { idleSeconds: 45, maxSessionSeconds: 7200 });
    expect(capped.idleSeconds).toBe(45);
    expect(capped.maxSessionSeconds).toBe(3600);
    const ignored = effectiveLimits({ idleSeconds: 600 }, { idleSeconds: 0 });
    expect(ignored.idleSeconds).toBe(600);
  });
});

describe("alarm computation", () => {
  test("no alarm while awaiting credentials or resting", () => {
    for (const status of ["awaiting_credentials", "idle", "completed", "failed", "terminated"] as const) {
      expect(nextAlarmAt(makeRecord({ status }))).toBeNull();
    }
  });

  test("provisioning arms the provision timeout", () => {
    const record = makeRecord({ status: "provisioning", provisionStartedAt: T0 });
    expect(nextAlarmAt(record)).toBe(T0 + Limits.provisionTimeoutSeconds * 1000);
    expect(dueTimer(record, T0 + 1000)).toBeNull();
    expect(dueTimer(record, T0 + Limits.provisionTimeoutSeconds * 1000)).toBe("provision-timeout");
  });

  test("between turns the idle clock runs from the last interaction", () => {
    const record = makeRecord({
      status: "running",
      pendingTurns: 0,
      lastInteractionAt: T0,
      lastActivityAt: T0 + 20 * MIN, // heartbeats do not keep an idle VM alive
      vm: { microvmId: "vm-1", endpoint: "e", startedAt: T0, deadlineAt: T0 + 4 * 60 * MIN },
    });
    expect(nextAlarmAt(record)).toBe(T0 + 30 * MIN);
    expect(dueTimer(record, T0 + 30 * MIN)).toBe("idle");
  });

  test("mid-turn only runner silence counts", () => {
    const record = makeRecord({
      status: "running",
      pendingTurns: 1,
      lastInteractionAt: T0,
      lastActivityAt: T0 + 20 * MIN,
      vm: { microvmId: "vm-1", endpoint: "e", startedAt: T0, deadlineAt: T0 + 4 * 60 * MIN },
    });
    expect(nextAlarmAt(record)).toBe(T0 + 50 * MIN);
    expect(dueTimer(record, T0 + 31 * MIN)).toBeNull();
  });

  test("the hard deadline wins when several timers are due", () => {
    const record = makeRecord({
      status: "running",
      pendingTurns: 0,
      lastInteractionAt: T0,
      vm: { microvmId: "vm-1", endpoint: "e", startedAt: T0, deadlineAt: T0 + 10 * MIN },
    });
    expect(nextAlarmAt(record)).toBe(T0 + 10 * MIN);
    expect(timers(record).map((t) => t.kind).sort()).toEqual(["deadline", "idle"]);
    expect(dueTimer(record, T0 + 60 * MIN)).toBe("deadline");
  });

  test("stopping arms a short force-terminate timer", () => {
    const record = makeRecord({ status: "stopping", stopRequestedAt: T0 });
    expect(nextAlarmAt(record)).toBe(T0 + STOP_GRACE_MS);
    expect(dueTimer(record, T0 + STOP_GRACE_MS)).toBe("stop-timeout");
  });

  test("a resting record that still has a VM keeps the deadline armed", () => {
    const record = makeRecord({ status: "idle", vm: { microvmId: "v", endpoint: "e", startedAt: T0, deadlineAt: T0 + MIN } });
    expect(nextAlarmAt(record)).toBe(T0 + MIN);
  });
});

describe("VM wiring", () => {
  test("ws(s) control URL and proxy URLs", () => {
    expect(toWebSocketOrigin("https://cp.example.com/")).toBe("wss://cp.example.com");
    expect(toWebSocketOrigin("http://host.docker.internal:1337")).toBe("ws://host.docker.internal:1337");
    expect(vmUrls("http://host.docker.internal:1337/", "linear_s1", { owner: "acme", name: "app" })).toEqual({
      controlUrl: "ws://host.docker.internal:1337/vm/linear_s1/ws",
      cloneUrl: "http://host.docker.internal:1337/git/linear_s1/acme/app.git",
      llmBaseUrl: "http://host.docker.internal:1337/llm/linear_s1",
    });
  });

  test("linked users author commits; otherwise the bot with a co-author", () => {
    const bot = { name: "lca-agent[bot]", email: "1+lca-agent[bot]@users.noreply.github.com" };
    const requester = { id: "u1", name: "Ada", email: "ada@example.com" };
    expect(
      gitIdentity({ linked: { id: 7, login: "ada", noreplyEmail: "7+ada@users.noreply.github.com" }, bot, requester }),
    ).toEqual({ authorName: "ada", authorEmail: "7+ada@users.noreply.github.com", coAuthors: [] });
    expect(gitIdentity({ linked: null, bot, requester })).toEqual({
      authorName: bot.name,
      authorEmail: bot.email,
      coAuthors: ["Ada <ada@example.com>"],
    });
    expect(gitIdentity({ linked: null, bot, requester: { id: "u2" } }).coAuthors).toEqual([]);
  });

  test("buildStartRequest wires the proxies and the remaining budget", () => {
    const record = makeRecord({ costUsd: 4 });
    const start = buildStartRequest({
      record,
      vmOrigin: "http://host.docker.internal:1337",
      sessionToken: "tok",
      workdir: "/work/app",
      setupCommands: ["bun install"],
      model: "claude-opus-5-5",
      git: { authorName: "a", authorEmail: "a@x", coAuthors: [] },
      prompt: initialPrompt(record, []),
    });
    expect(start.sessionKey).toBe(record.key);
    expect(start.controlUrl).toBe("ws://host.docker.internal:1337/vm/linear_sess-1/ws");
    expect(start.repo).toEqual({
      cloneUrl: "http://host.docker.internal:1337/git/linear_sess-1/acme/app.git",
      baseBranch: "main",
      branch: "agent/eng-42",
      workdir: "/work/app",
    });
    expect(start.agent.llmBaseUrl).toBe("http://host.docker.internal:1337/llm/linear_sess-1");
    expect(start.agent.maxBudgetUsd).toBe(Limits.maxBudgetUsd - 4);
    expect(start.agent.prompt).toContain("Fix the login bug");
    expect(start.agent.systemPromptAppend).toContain("agent/eng-42");
  });

  test("a resumed session's prompt mentions the branch and folds follow-ups", () => {
    const prompt = initialPrompt(makeRecord({ provisions: 1 }), ["also add a test"]);
    expect(prompt).toContain("resuming");
    expect(prompt).toContain("- also add a test");
  });

  test("withPullRequest mentions the PR once", () => {
    expect(withPullRequest("Done.", "https://gh/pr/1")).toBe("Done.\n\nPull request: https://gh/pr/1");
    expect(withPullRequest("See https://gh/pr/1", "https://gh/pr/1")).toBe("See https://gh/pr/1");
    expect(withPullRequest("Done.", null)).toBe("Done.");
  });
});

describe("cost accounting", () => {
  test("the runner's cumulative total is folded in as deltas", () => {
    let record = { costUsd: 0, vmCostUsd: 0 };
    record = accrueCost(record, 0.5);
    record = accrueCost(record, 1.25);
    expect(record).toEqual({ costUsd: 1.25, vmCostUsd: 1.25 });
    // A new VM (re-provision) resets vmCostUsd; prior spend is kept.
    record = accrueCost({ ...record, vmCostUsd: 0 }, 0.25);
    expect(record.costUsd).toBeCloseTo(1.5);
    // A lower total without a reset is a fresh query: counted in full.
    record = accrueCost(record, 0.1);
    expect(record.costUsd).toBeCloseTo(1.6);
    expect(accrueCost(record, Number.NaN).costUsd).toBeCloseTo(1.6);
  });
});

describe("queued kick", () => {
  test("a session stuck in queued is re-kicked", () => {
    const record = makeRecord({ status: "queued", updatedAt: T0 });
    expect(nextAlarmAt(record)).toBe(T0 + QUEUED_KICK_MS);
    expect(dueTimer(record, T0 + QUEUED_KICK_MS)).toBe("queued-kick");
  });
});
