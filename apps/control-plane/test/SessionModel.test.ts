import { Limits, McpServerName } from "@sortie/core";
import { describe, expect, test } from "bun:test";
import { makeAgentBundle } from "@sortie/testing";
import * as Redacted from "effect/Redacted";
import {
  accrueCost,
  AUTH_REFRESH_MARGIN_MS,
  AUTH_TOKEN_MINUTES,
  authExpiresAt,
  authNeedsRefresh,
  branchName,
  deadlineMessage,
  formatDuration,
  HARD_CAP_GRACE_SECONDS,
  KEEPALIVE_INTERVAL_MS,
  KEEPALIVE_MAX_FAILURES,
  KEEPALIVE_RETRY_MS,
  keepaliveIntervalMs,
  recordKeepalive,
  KEEPALIVE_WINDOW_SECONDS,
  enqueueCommand,
  isNewRunnerSeq,
  MAX_OUTBOX,
  type OutboxEntry,
  pruneOutbox,
  runnerHeartbeatSeconds,
  VM_LOST_MIN_OUTAGE_MS,
  vmLostAfterMs,
  vmGoneMessage,
  vmLost,
  sandboxAutoStopSeconds,
  vmStateVerdict,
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
      lastKeepaliveAt: T0 + 28 * MIN, // neither do keepalives
      vm: { sandboxId: "vm-1", endpoint: "e", startedAt: T0, deadlineAt: T0 + 4 * 60 * MIN },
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
      lastKeepaliveAt: T0 + 48 * MIN,
      vm: { sandboxId: "vm-1", endpoint: "e", startedAt: T0, deadlineAt: T0 + 4 * 60 * MIN },
    });
    expect(nextAlarmAt(record)).toBe(T0 + 50 * MIN);
    expect(dueTimer(record, T0 + 31 * MIN)).toBeNull();
  });

  test("the hard deadline wins when several timers are due", () => {
    const record = makeRecord({
      status: "running",
      pendingTurns: 0,
      lastInteractionAt: T0,
      vm: { sandboxId: "vm-1", endpoint: "e", startedAt: T0, deadlineAt: T0 + 10 * MIN },
    });
    expect(nextAlarmAt(record)).toBe(T0 + 5 * MIN); // first keepalive
    expect(timers(record).map((t) => t.kind).sort()).toEqual(["deadline", "idle", "keepalive"]);
    expect(dueTimer(record, T0 + 60 * MIN)).toBe("deadline");
  });

  test("stopping arms a short force-terminate timer", () => {
    const record = makeRecord({
      status: "stopping",
      stopRequestedAt: T0,
      lastKeepaliveAt: T0,
      vm: { sandboxId: "vm-1", endpoint: "e", startedAt: T0 - 10 * MIN, deadlineAt: T0 }, // deadline-triggered stop
    });
    expect(nextAlarmAt(record)).toBe(T0 + STOP_GRACE_MS);
    expect(dueTimer(record, T0 + STOP_GRACE_MS)).toBe("stop-timeout");
  });

  test("a resting record that still has a VM keeps the deadline armed", () => {
    const record = makeRecord({ status: "idle", vm: { sandboxId: "v", endpoint: "e", startedAt: T0, deadlineAt: T0 + MIN } });
    expect(nextAlarmAt(record)).toBe(T0 + MIN);
  });
});

describe("VM wiring", () => {
  test("ws(s) control URL and proxy URLs", () => {
    expect(toWebSocketOrigin("https://cp.example.com/")).toBe("wss://cp.example.com");
    expect(toWebSocketOrigin("https://sortie-dev.trycloudflare.com")).toBe("wss://sortie-dev.trycloudflare.com");
    expect(toWebSocketOrigin("http://localhost:1337")).toBe("ws://localhost:1337");
    expect(vmUrls("https://sortie-dev.trycloudflare.com/", "linear_s1", { owner: "acme", name: "app" })).toEqual({
      controlUrl: "wss://sortie-dev.trycloudflare.com/vm/linear_s1/ws",
      cloneUrl: "https://sortie-dev.trycloudflare.com/git/linear_s1/acme/app.git",
      llmBaseUrl: "https://sortie-dev.trycloudflare.com/llm/linear_s1",
      rescueUrl: "https://sortie-dev.trycloudflare.com/rescue/linear_s1",
      mcpBaseUrl: "https://sortie-dev.trycloudflare.com/mcp/linear_s1",
    });
  });

  test("linked users author commits; otherwise the bot with a co-author", () => {
    const bot = { name: "sortie-agent[bot]", email: "1+sortie-agent[bot]@users.noreply.github.com" };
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
      vmOrigin: "https://sortie-dev.trycloudflare.com",
      sessionToken: "tok",
      bundle: makeAgentBundle({ mcp: { [McpServerName.make("linear")]: {} } }),
      workdir: "/work/app",
      setupCommands: ["bun install"],
      model: "claude-opus-5-5",
      git: { authorName: "a", authorEmail: "a@x", coAuthors: [] },
      prompt: initialPrompt(record, []),
    });
    expect(start.sessionKey).toBe(record.key);
    expect(start.controlUrl).toBe("wss://sortie-dev.trycloudflare.com/vm/linear_sess-1/ws");
    expect(start.repo).toEqual({
      cloneUrl: "https://sortie-dev.trycloudflare.com/git/linear_sess-1/acme/app.git",
      baseBranch: "main",
      branch: "agent/eng-42",
      workdir: "/work/app",
    });
    expect(start.agent.auth).toEqual({
      _tag: "api_key",
      baseUrl: "https://sortie-dev.trycloudflare.com/llm/linear_sess-1",
      key: Redacted.make("tok"),
    });
    expect(start.mcp.map((endpoint) => endpoint.url)).toEqual([
      "https://sortie-dev.trycloudflare.com/mcp/linear_sess-1/linear",
    ]);
    expect(start.agent.maxBudgetUsd).toBe(Limits.maxBudgetUsd - 4);
    expect(start.agent.prompt).toContain("Fix the login bug");
    expect(start.agent.systemPromptAppend).toContain("agent/eng-42");
    // Default idle (30m) → the runner's default 20s heartbeat.
    expect(start.control).toEqual({ heartbeatSeconds: 20 });
  });

  test("runner heartbeat stays well inside the idle window", () => {
    expect(runnerHeartbeatSeconds({ idleSeconds: 1800 })).toBe(20);
    expect(runnerHeartbeatSeconds({ idleSeconds: 60 })).toBe(10);
    expect(runnerHeartbeatSeconds({ idleSeconds: 12 })).toBe(5);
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

describe("hard deadline (SESSION_MAX_SECONDS)", () => {
  test("effective max = min(env limit or default, SESSION_MAX_SECONDS)", () => {
    expect(effectiveLimits().maxSessionSeconds).toBe(Limits.maxSessionSeconds);
    expect(effectiveLimits({}, { maxSessionSeconds: 90 }).maxSessionSeconds).toBe(90);
    expect(effectiveLimits({ maxSessionSeconds: 3600 }, { maxSessionSeconds: 90 }).maxSessionSeconds).toBe(90);
    expect(effectiveLimits({ maxSessionSeconds: 60 }, { maxSessionSeconds: 90 }).maxSessionSeconds).toBe(60);
    // The cap never lengthens and 0 / unset is ignored.
    expect(effectiveLimits({}, { maxSessionSeconds: 99 * 3600 }).maxSessionSeconds).toBe(Limits.maxSessionSeconds);
    expect(effectiveLimits({ maxSessionSeconds: 3600 }, { maxSessionSeconds: 0 }).maxSessionSeconds).toBe(3600);
  });

  test("the Boat auto-stop hard cap is the deadline plus a grace longer than the stop grace", () => {
    expect(sandboxAutoStopSeconds({ maxSessionSeconds: 90 })).toBe(90 + HARD_CAP_GRACE_SECONDS);
    expect(sandboxAutoStopSeconds(effectiveLimits())).toBe(Limits.maxSessionSeconds + HARD_CAP_GRACE_SECONDS);
    expect(HARD_CAP_GRACE_SECONDS * 1000).toBeGreaterThan(STOP_GRACE_MS);
  });

  test("deadline → stopping → stop-timeout fires before Boat's auto-stop", () => {
    const limits = effectiveLimits({}, { maxSessionSeconds: 90 });
    const vm = { sandboxId: "vm-1", endpoint: "e", startedAt: T0, deadlineAt: T0 + limits.maxSessionSeconds * 1000 };
    const running = makeRecord({ status: "running", limits, vm, pendingTurns: 1, lastActivityAt: T0 + 80_000 });
    // Before the deadline nothing is due; at it, the deadline is.
    expect(nextAlarmAt(running)).toBe(vm.deadlineAt);
    expect(dueTimer(running, vm.deadlineAt - 1)).toBeNull();
    expect(dueTimer(running, vm.deadlineAt)).toBe("deadline");
    // The DO marks the session stopping (deadline): the deadline disarms, the stop-timeout arms.
    const stopping = { ...running, status: "stopping" as const, stopReason: "deadline" as const, stopRequestedAt: vm.deadlineAt };
    expect(timers(stopping).map((t) => t.kind)).not.toContain("deadline");
    expect(dueTimer(stopping, vm.deadlineAt + 1000)).toBeNull();
    const stopAt = nextAlarmAt(stopping);
    expect(stopAt).toBe(vm.deadlineAt + STOP_GRACE_MS);
    expect(dueTimer(stopping, vm.deadlineAt + STOP_GRACE_MS)).toBe("stop-timeout");
    expect(stopAt!).toBeLessThan(T0 + sandboxAutoStopSeconds(limits) * 1000);
  });

  test("the deadline wins over every other due timer", () => {
    const record = makeRecord({
      status: "running",
      lastInteractionAt: T0,
      vm: { sandboxId: "vm-1", endpoint: "e", startedAt: T0, deadlineAt: T0 + 10 * MIN },
    });
    expect(dueTimer(record, T0 + 60 * MIN)).toBe("deadline");
  });

  test("time-limit message", () => {
    expect(formatDuration(4 * 3600)).toBe("4h");
    expect(formatDuration(5400)).toBe("1h 30m");
    expect(formatDuration(90)).toBe("1m 30s");
    expect(formatDuration(45)).toBe("45s");
    const record = makeRecord({ limits: effectiveLimits({}, { maxSessionSeconds: 90 }) });
    expect(deadlineMessage(record)).toBe(
      "Time limit (1m 30s) reached — work so far is pushed to `agent/eng-42`. Send a message to continue in a fresh sandbox.",
    );
    expect(deadlineMessage({ ...record, prUrl: "https://gh/pr/1" })).toContain("`agent/eng-42` (https://gh/pr/1)");
  });
});

describe("keepalive", () => {
  const vm = { sandboxId: "vm-1", endpoint: "e", startedAt: T0, deadlineAt: T0 + 4 * 60 * MIN };

  test("SESSION_KEEPALIVE_SECONDS only shortens the period, and maxIdle/3 still bounds it", () => {
    expect(keepaliveIntervalMs(undefined, 15)).toBe(15_000);
    expect(keepaliveIntervalMs(undefined, 3600)).toBe(KEEPALIVE_INTERVAL_MS);
    expect(keepaliveIntervalMs(undefined, 0)).toBe(KEEPALIVE_INTERVAL_MS);
    expect(keepaliveIntervalMs(30, 15)).toBe(9_000); // floor(30s/3) - 1s
    expect(effectiveLimits({}, { keepaliveSeconds: 15 }).keepaliveSeconds).toBe(15);
    expect(effectiveLimits({}, { keepaliveSeconds: 0 }).keepaliveSeconds).toBeUndefined();
    expect(effectiveLimits().keepaliveSeconds).toBeUndefined();
  });

  test("a capped period drives the timer, retries included", () => {
    const limits = effectiveLimits({}, { keepaliveSeconds: 15 });
    const fresh = makeRecord({ status: "running", vm, limits });
    expect(timers(fresh).find((t) => t.kind === "keepalive")?.at).toBe(T0 + 15_000);
    const failing = makeRecord({ status: "running", vm, limits, lastKeepaliveAt: T0 + 15_000, keepaliveFailures: 1 });
    expect(timers(failing).find((t) => t.kind === "keepalive")?.at).toBe(T0 + 30_000);
    // Keepalives never move the idle timer.
    const idle = timers(failing).find((t) => t.kind === "idle")?.at;
    expect(idle).toBe(timers(fresh).find((t) => t.kind === "idle")?.at);
  });

  test("VM state verdicts for a failed keepalive", () => {
    expect(vmStateVerdict("SUSPENDED")).toBe("resume");
    expect(vmStateVerdict("suspending")).toBe("resume");
    expect(vmStateVerdict("TERMINATED")).toBe("gone");
    expect(vmStateVerdict("FAILED")).toBe("gone");
    expect(vmStateVerdict("RUNNING")).toBe("count");
    expect(vmStateVerdict("PENDING")).toBe("count");
    expect(vmGoneMessage({ branch: "agent/x" }, "TERMINATED", "sandbox deleted")).toContain(
      "(TERMINATED: sandbox deleted)",
    );
  });

  test("interval is 5 minutes and always below window/3", () => {
    expect(keepaliveIntervalMs()).toBe(KEEPALIVE_INTERVAL_MS);
    expect(KEEPALIVE_INTERVAL_MS).toBe(5 * MIN);
    expect(keepaliveIntervalMs()).toBeLessThan((KEEPALIVE_WINDOW_SECONDS * 1000) / 3);
    expect(keepaliveIntervalMs(600)).toBeLessThan(200_000);
    expect(KEEPALIVE_RETRY_MS).toBeLessThan(keepaliveIntervalMs());
    expect(KEEPALIVE_WINDOW_SECONDS * 1000).toBeGreaterThan(KEEPALIVE_MAX_FAILURES * keepaliveIntervalMs() - 1);
  });

  test("armed only while a VM is live and not stopping", () => {
    for (const status of ["provisioning", "running"] as const) {
      const kinds = timers(makeRecord({ status, vm, provisionStartedAt: T0, stopRequestedAt: T0 })).map((t) => t.kind);
      expect(kinds).toContain("keepalive");
    }
    // A stop is bounded by the stop grace; a ping to an exiting runner must not report "lost contact".
    expect(timers(makeRecord({ status: "stopping", vm, stopRequestedAt: T0 })).map((t) => t.kind)).toEqual(["stop-timeout"]);
    for (const status of ["queued", "awaiting_credentials", "idle", "completed", "failed", "terminated"] as const) {
      expect(timers(makeRecord({ status, vm })).map((t) => t.kind)).not.toContain("keepalive");
    }
    expect(timers(makeRecord({ status: "running", vm: null })).map((t) => t.kind)).not.toContain("keepalive");
  });

  test("first keepalive one interval after VM start, then one interval after the last", () => {
    const record = makeRecord({ status: "running", vm, pendingTurns: 1, lastActivityAt: T0 });
    expect(nextAlarmAt(record)).toBe(T0 + 5 * MIN);
    expect(dueTimer(record, T0 + 5 * MIN)).toBe("keepalive");
    const after = { ...record, ...recordKeepalive(record, true, T0 + 5 * MIN) };
    expect(nextAlarmAt(after)).toBe(T0 + 10 * MIN);
  });

  test("a failed keepalive retries sooner", () => {
    const record = makeRecord({ status: "running", vm, pendingTurns: 1, lastActivityAt: T0 + 5 * MIN });
    const failed = { ...record, ...recordKeepalive(record, false, T0 + 5 * MIN) };
    expect(failed.keepaliveFailures).toBe(1);
    expect(nextAlarmAt(failed)).toBe(T0 + 5 * MIN + KEEPALIVE_RETRY_MS);
  });

  test("keepalives are not session activity (idle still fires)", () => {
    const record = makeRecord({ status: "running", vm, pendingTurns: 0, lastInteractionAt: T0, lastActivityAt: T0 });
    let current = record;
    for (let t = 5; t < 30; t += 5) current = { ...current, ...recordKeepalive(current, true, T0 + t * MIN) };
    expect(current.lastActivityAt).toBe(T0);
    expect(current.lastInteractionAt).toBe(T0);
    expect(dueTimer(current, T0 + 30 * MIN)).toBe("idle"); // idle and keepalive both due: idle wins
  });

  test("timer precedence: deadline > stop-timeout > provision-timeout > idle > keepalive", () => {
    const provisioning = makeRecord({ status: "provisioning", vm, provisionStartedAt: T0 });
    expect(dueTimer(provisioning, T0 + 5 * MIN)).toBe("provision-timeout"); // both due at T0+5m
    const late = makeRecord({ status: "running", vm: { ...vm, deadlineAt: T0 + 5 * MIN }, lastInteractionAt: T0 - 30 * MIN });
    expect(dueTimer(late, T0 + 5 * MIN)).toBe("deadline");
    const stopping = makeRecord({ status: "stopping", vm, stopRequestedAt: T0 + 4.5 * MIN });
    expect(dueTimer(stopping, T0 + 5 * MIN)).toBeNull(); // no keepalive while stopping
    expect(dueTimer(stopping, T0 + 4.5 * MIN + STOP_GRACE_MS)).toBe("stop-timeout");
  });

  test("failure counting: N consecutive failures over the minimum outage mean the VM is lost; a success resets", () => {
    const quiet = T0 - MIN; // runner last heard before the failures began
    let r: { keepaliveFailures: number; keepaliveFailingSince?: number | null } = { keepaliveFailures: 0 };
    r = recordKeepalive(r, false, T0);
    expect(r.keepaliveFailingSince).toBe(T0);
    r = recordKeepalive(r, false, T0 + MIN);
    expect(r.keepaliveFailingSince).toBe(T0); // the run started at the first failure
    const limits = effectiveLimits();
    expect(vmLost({ ...r, lastActivityAt: quiet, limits }, T0 + MIN)).toBe(false);
    r = recordKeepalive(r, true, T0 + 2 * MIN);
    expect(r).toMatchObject({ keepaliveFailures: 0, keepaliveFailingSince: null });
    for (let i = 0; i < KEEPALIVE_MAX_FAILURES; i++) r = recordKeepalive(r, false, T0 + (3 + i) * MIN);
    expect(r.keepaliveFailures).toBe(KEEPALIVE_MAX_FAILURES);
    expect(vmLost({ ...r, lastActivityAt: quiet, limits }, T0 + 5 * MIN)).toBe(true);
  });

  test("a short outage (fast keepalives) is not a lost VM; nor is one whose runner is still talking", () => {
    const limits = effectiveLimits(); // idle 30m → 2-minute window
    expect(vmLostAfterMs(limits)).toBe(VM_LOST_MIN_OUTAGE_MS);
    // 10s keepalives: 3 failures within 20s of a network partition.
    let r: { keepaliveFailures: number; keepaliveFailingSince?: number | null } = { keepaliveFailures: 0 };
    for (let i = 0; i < 3; i++) r = recordKeepalive(r, false, T0 + i * 10_000);
    const quiet = T0 - 5_000;
    expect(vmLost({ ...r, lastActivityAt: quiet, limits }, T0 + 20_000)).toBe(false);
    expect(vmLost({ ...r, lastActivityAt: quiet, limits }, T0 + VM_LOST_MIN_OUTAGE_MS - 1)).toBe(false);
    expect(vmLost({ ...r, lastActivityAt: quiet, limits }, T0 + VM_LOST_MIN_OUTAGE_MS)).toBe(true);
    // Keepalives failing but the runner reconnected / sent frames since: alive.
    expect(vmLost({ ...r, lastActivityAt: T0 + 30_000, limits }, T0 + 10 * MIN)).toBe(false);
  });

  test("the lost window is 3/4 of a short idle window, and always outlasts a live runner's redial", () => {
    for (const idleSeconds of [60, 90, 300, 1800]) {
      const window = vmLostAfterMs({ idleSeconds });
      expect(window).toBeLessThan(idleSeconds * 1000); // reported before idle would reap
      const heartbeat = runnerHeartbeatSeconds({ idleSeconds }) * 1000;
      expect(window).toBeGreaterThan(2.5 * heartbeat + 15_000); // detection + max backoff
    }
    expect(vmLostAfterMs({ idleSeconds: 90 })).toBe(67_500);
  });

  test("control-channel delivery helpers: runner seq dedupe, command outbox", () => {
    expect(isNewRunnerSeq({ runnerSeq: 5 }, 6)).toBe(true);
    expect(isNewRunnerSeq({ runnerSeq: 5 }, 5)).toBe(false);
    expect(isNewRunnerSeq({}, 1)).toBe(true);
    expect(isNewRunnerSeq({ runnerSeq: 5 }, undefined)).toBe(true); // heartbeats are unsequenced
    let r: { commandSeq?: number; outbox?: ReadonlyArray<OutboxEntry> } = {};
    r = { ...r, ...enqueueCommand(r, { _tag: "Prompt", text: "a" }) };
    r = { ...r, ...enqueueCommand(r, { _tag: "Stop" }) };
    expect(r.commandSeq).toBe(2);
    expect(r.outbox!.map((e) => e.seq)).toEqual([1, 2]);
    expect(pruneOutbox(r.outbox, 1).map((e) => e.seq)).toEqual([2]);
    expect(pruneOutbox(undefined, 3)).toEqual([]);
    let big: { commandSeq?: number; outbox?: ReadonlyArray<OutboxEntry> } = {};
    for (let i = 0; i < MAX_OUTBOX + 5; i++) big = { ...big, ...enqueueCommand(big, { _tag: "Stop" }) };
    expect(big.outbox).toHaveLength(MAX_OUTBOX);
    expect(big.outbox![0]!.seq).toBe(6);
  });
});

describe("data-plane auth token refresh", () => {
  test("mint when missing, for another VM, or within the refresh margin of expiry", () => {
    const expiresAt = authExpiresAt(T0);
    expect(expiresAt).toBe(T0 + AUTH_TOKEN_MINUTES * MIN);
    const cached = { sandboxId: "vm-1", expiresAt };
    expect(authNeedsRefresh(null, "vm-1", T0)).toBe(true);
    expect(authNeedsRefresh(cached, "vm-2", T0)).toBe(true);
    expect(authNeedsRefresh(cached, "vm-1", T0 + MIN)).toBe(false);
    expect(authNeedsRefresh(cached, "vm-1", expiresAt - AUTH_REFRESH_MARGIN_MS - 1)).toBe(false);
    expect(authNeedsRefresh(cached, "vm-1", expiresAt - AUTH_REFRESH_MARGIN_MS)).toBe(true);
    expect(authNeedsRefresh(cached, "vm-1", expiresAt + MIN)).toBe(true);
    // The margin exceeds a keepalive interval, so a keepalive never uses a token about to lapse.
    expect(AUTH_REFRESH_MARGIN_MS).toBeGreaterThan(KEEPALIVE_INTERVAL_MS);
  });
});
