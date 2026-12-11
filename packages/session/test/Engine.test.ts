import * as Clock from "effect/Clock";
import {
  AgentName,
  CredentialCooldowns,
  StartRequestJson,
  SandboxNoCapacity,
  SandboxRateLimited,
  SandboxStartLimited,
  SandboxRejected,
  SandboxUnavailable,
  SandboxNotReady,
  McpServerName,
  SessionKey,
  type SessionStarted,
  type RunnerEvent,
} from "@sortie/core";
import { makeAgentBundle, testSandboxId } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { Timing } from "../src/Limits.ts";
import { untrustedContext } from "../src/Prompt.ts";
import { RepositoryLookupFailed } from "../src/services.ts";
import { TERMINAL } from "../src/Record.ts";
import {
  both,
  CredentialVault,
  IntegrationError,
  KEY,
  PullRequestFailed,
  pushed,
  rejected,
  rescued,
  SandboxLedger,
  scenario,
  SessionSlots,
  SessionStore,
  startEvent,
  TestRunnerChannel,
  TestSandboxes,
  TestLeases,
  turn,
  World,
} from "./harness.ts";

const lingering = (lingerSeconds: number) => ({ agents: [makeAgentBundle({ limits: { lingerSeconds } })] as const });
const key = SessionKey.make(KEY);
const notReady = new SandboxNotReady({ sandboxId: "sbx_1", message: "booting" });
const unavailable = new SandboxUnavailable({ operation: "x", message: "502" });

describe("a session", () => {
  test("runs, pushes, opens the pull request, reports and deletes its VM", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        const channel = yield* TestRunnerChannel;
        const started = yield* session.start();
        expect(started).toMatchObject({ _tag: "Accepted", replayed: false, session: { status: "queued", agent: "tester" } });
        yield* session.running;
        expect((yield* session.record).status).toBe("running");
        yield* session.runner({ _tag: "Thought", text: "hm", ephemeral: false }, pushed(), turn());

        expect(yield* session.tags).toEqual(["Thought", "Link", "TurnCompleted", "Completed"]);
        const handoff = yield* session.handoff;
        expect(handoff).toMatchObject({
          outcome: "completed",
          pushed: true,
          commits: 2,
          summary: "Done.",
          pullRequest: { number: 1 },
          vms: 1,
          cost: { usd: 1, turns: 3, estimated: true },
          canHandOffTo: ["reviewer"],
        });
        expect((yield* sandboxes.live).length).toBe(0);
        expect((yield* channel.closed).length).toBe(1);
        // Deletion is only believed when the operation completed and the sandbox is gone.
        expect((yield* session.record).deletions.length).toBe(1);
        yield* sandboxes.completeDeletions;
        yield* session.pass(Timing.verifyBackoffMs[0]);
        expect((yield* session.record).deletions).toEqual([]);
        const ledger = yield* SandboxLedger;
        expect(yield* ledger.entries).toEqual([]);
        expect(yield* ledger.deletions).toEqual([]);
        expect((yield* (yield* World).delivered).map((event) => event.seq)).toEqual([1, 2, 3, 4]);
        expect((yield* (yield* World).delivered)[0]?.metadata).toEqual({ boardTaskId: "t1" });
      }),
    ));

  test("the start request carries the token, the bearer and the agent; the record carries neither", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        const sandboxes = yield* TestSandboxes;
        const request = (yield* sandboxes.started)[0]!.request;
        expect(request.agent.auth).toMatchObject({ _tag: "oauth" });
        expect(request.agent.bundle.spec.name).toBe(AgentName.make("tester"));
        expect(request.controlUrl).toBe(`wss://vm.test/vm/${KEY}/ws`);
        const token = Redacted.value(request.sessionToken);
        const record = yield* session.record;
        expect(JSON.stringify(record)).not.toContain(token);
        expect(JSON.stringify(record)).not.toContain("claude-token");
        expect(yield* session.call((engine) => engine.authorize(token))).toMatchObject({ agent: "tester", push: true });
        expect(yield* session.call((engine) => engine.authorize("other"))).toBeNull();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        expect(yield* session.call((engine) => engine.authorize(token))).toBeNull();
      }),
    ));

  test("a repeated start changes nothing", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        expect(yield* session.start(startEvent({ task: { title: "Other", body: "x" } }))).toMatchObject({ replayed: true });
        expect((yield* (yield* TestSandboxes).live).length).toBe(1);
      }),
    ));

  test("is forgotten long after it ended", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        yield* (yield* TestSandboxes).completeDeletions;
        yield* session.pass(Timing.retentionMs + 1);
        expect(yield* session.call((engine) => engine.view)).toBeNull();
        expect(Option.isNone(yield* (yield* SessionStore).getAlarm)).toBe(true);
      }),
    ));
});

describe("start rules", () => {
  test("a selected repository uses its real default branch", () =>
    scenario((session) => Effect.gen(function* () {
      yield* session.start(startEvent({ hints: { repository: "acme/other" } }));
      expect((yield* session.record).repo.baseBranch).toBe("master");
      const request = (yield* (yield* TestSandboxes).started)[0]!.request;
      expect(request.repo.baseBranch).toBe("master");
    }), { agents: [makeAgentBundle({ repositories: ["acme/*"] })], defaultBranch: () => Effect.succeed("master") }));

  test("an explicit base branch wins without a metadata lookup", () =>
    scenario((session) => Effect.gen(function* () {
      yield* session.start(startEvent({ hints: { repository: "acme/other", baseBranch: "release" } }));
      expect((yield* session.record).repo.baseBranch).toBe("release");
    }), {
      agents: [makeAgentBundle({ repositories: ["acme/*"] })],
      defaultBranch: () => Effect.die("explicit base must skip metadata"),
    }));

  test("failed metadata lookup never silently falls back to main", () =>
    scenario((session) => Effect.gen(function* () {
      expect(yield* session.start(startEvent({ hints: { repository: "acme/other" } }))).toMatchObject({
        _tag: "Rejected", code: "internal",
      });
      expect(yield* session.call((engine) => engine.view)).toBeNull();
    }), {
      agents: [makeAgentBundle({ repositories: ["acme/*"] })],
      defaultBranch: () => Effect.fail(new RepositoryLookupFailed({ message: "unavailable" })),
    }));
  const refused = (event: ReturnType<typeof startEvent>, code: string, agents?: Parameters<typeof scenario>[1]) =>
    scenario(
      (session) =>
        Effect.gen(function* () {
          expect(yield* session.start(event)).toMatchObject({ _tag: "Rejected", code });
          expect(yield* session.call((engine) => engine.view)).toBeNull();
        }),
      agents,
    );

  test("an unknown agent is an error, never the default", () => refused(startEvent({ hints: { agent: "nope" } }), "unknown_agent"));
  test("a repository outside the allowlist", () => refused(startEvent({ hints: { repository: "evil/repo" } }), "repository_not_allowed"));
  test("a base branch that is not one", () => refused(startEvent({ hints: { baseBranch: "--upload-pack=x" } }), "repository_not_allowed"));

  test("an explicit work branch is the session's branch, with its compare-and-swap base on the first VM", () =>
    scenario((session) => Effect.gen(function* () {
      const head = "a".repeat(40);
      yield* session.start(startEvent({ hints: { workBranch: "agent/bd-feature", expectedHead: head } }));
      expect((yield* session.record).branch).toBe("agent/bd-feature");
      const request = (yield* (yield* TestSandboxes).started)[0]!.request;
      expect(request.repo.branch).toBe("agent/bd-feature");
      expect(request.repo.expectedHead).toBe(head);
    })));

  test("a work branch may not be the base or default branch, a non-branch, or given to an agent that does not push", () =>
    Effect.runPromise(Effect.gen(function* () {
      for (const [hints, agents] of [
        [{ workBranch: "main" }, undefined],
        [{ workBranch: "release", baseBranch: "release" }, undefined],
        [{ workBranch: "--upload-pack=x" }, undefined],
        [{ workBranch: "agent/x", expectedHead: "not-a-sha" }, undefined],
        [{ workBranch: "agent/x", agent: "reviewer" }, undefined],
      ] as const) {
        yield* Effect.promise(() => refused(startEvent({ hints: hints as never }), "repository_not_allowed", agents));
      }
    })));

  test("the turn's models and the runner's activity reach the handoff and the view; nothing observed stays unknown", () =>
    scenario((session) => Effect.gen(function* () {
      yield* session.start();
      yield* session.running;
      yield* session.runner({ _tag: "Action", tool: "Bash", parameter: "bun test --token=SECRET src" });
      const live = yield* session.call((engine) => engine.view);
      expect(live?.activity).toMatchObject({ label: "Bash: bun" });
      expect(JSON.stringify(live)).not.toContain("SECRET");
      expect(live?.heartbeatAt).toBeNumber();
      yield* session.runner(pushed(), turn({ models: { requested: "sonnet", reported: "claude-sonnet-4-5", executed: ["claude-sonnet-4-5-20250929"] } }));
      const view = yield* session.call((engine) => engine.view);
      expect(view?.handoff?.models).toEqual({ requested: "sonnet", reported: "claude-sonnet-4-5", executed: ["claude-sonnet-4-5-20250929"] });
      expect(view?.models?.executed).toEqual(["claude-sonnet-4-5-20250929"]);
      expect(view?.activity ?? null).toBeNull();
    })));

  test("the configured agent source is refused case-insensitively on each trigger", () =>
    scenario((session) =>
      Effect.gen(function* () {
        for (const source of ["linear", "github", "slack", "http"]) {
          expect(yield* session.start(startEvent({ source }))).toMatchObject({
            _tag: "Rejected", code: "repository_not_allowed",
          });
        }
        expect(yield* session.call((engine) => engine.view)).toBeNull();
      }),
      { agentSourceRepository: "ACME/APP" },
    ));

  test("an allowed repository gets its own checkout", () =>
    scenario(
      (session) =>
        Effect.gen(function* () {
          yield* session.start(startEvent({ hints: { repository: "https://github.com/Acme/Other.git" } }));
          const { repo } = (yield* (yield* TestSandboxes).started)[0]!.request;
          expect(repo.cloneUrl).toContain("/acme/other.git");
          expect(repo.workdir).toBe("/home/user/workspace/acme-other");
        }),
      { agents: [makeAgentBundle({ repositories: ["acme/other"] })] },
    ));

  test("limits are clamped to the lowest of all layers", () =>
    scenario(
      (session) =>
        Effect.gen(function* () {
          yield* session.start();
          const { limits } = yield* session.record;
          // The environment's limits (the tests' own) are the lowest layer here; the deployment sets none of its own.
          expect(limits).toMatchObject({ maxBudgetUsd: 20, maxTurns: 200, maxSessionSeconds: 14_400, maxTurnSeconds: 14_400 });
        }),
      { agents: [makeAgentBundle({ limits: { maxBudgetUsd: 900, maxTurns: 9999, maxSessionSeconds: 999_999, maxTurnSeconds: 99_999 } })] },
    ));
});

describe("provisioning", () => {
  test("a lost create response does not make a second VM", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* sandboxes.loseCreates(unavailable, unavailable);
        yield* session.start();
        yield* session.pass(10_000);
        expect((yield* sandboxes.live).length).toBe(1);
        expect((yield* session.record).status).toBe("running");
      }),
    ));

  test("retries what may pass, honouring the provider's hint", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* sandboxes.failCreates(
          new SandboxRateLimited({ message: "slow down", retryAfterMs: 60_000 }),
          new SandboxNoCapacity({ message: "busy" }),
        );
        yield* session.start();
        yield* session.pass(59_000);
        expect((yield* sandboxes.live).length).toBe(0);
        yield* session.pass(10_000);
        expect((yield* sandboxes.live).length).toBe(1);
      }),
    ));

  test("Boat's hourly start limit: the session waits for the reset on its alarm and starts then; nothing fails", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* sandboxes.failCreates(new SandboxStartLimited({ message: "You used all 60 sandbox starts included in the last hour." }));
        yield* session.start();
        // Far past the create retries and the start timeout: still waiting, not failed.
        yield* session.pass(Timing.provisionTimeoutMs * 3);
        expect((yield* sandboxes.live).length).toBe(0);
        expect(yield* session.handoff).toBeNull();
        const waiting = yield* session.record;
        expect(waiting.status).toBe("provisioning");
        expect(waiting.startLimitUntil).toBeGreaterThan(0);
        expect(waiting.provision?.attempts).toBe(0);
        expect((yield* session.tags).filter((tag) => tag === "RateLimited")).toHaveLength(1);
        // Just before the reset nothing starts; just after it, the same session creates its VM.
        yield* session.pass(waiting.startLimitUntil! - (yield* Clock.currentTimeMillis) - 1000);
        expect((yield* sandboxes.live).length).toBe(0);
        yield* session.pass(5000);
        expect((yield* sandboxes.live).length).toBe(1);
        expect((yield* session.record).startLimitUntil ?? null).toBeNull();
        expect((yield* session.record).error).toBeNull();
      }),
    ));

  test("gives up after a bounded number of attempts, and frees its slot", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* sandboxes.failCreates(...Array.from({ length: 50 }, () => new SandboxNoCapacity({ message: "busy" })));
        yield* session.start();
        yield* session.pass(Timing.provisionTimeoutMs + 1000);
        expect(yield* session.handoff).toMatchObject({ outcome: "failed", error: { code: "no_capacity" } });
        expect((yield* session.record).slotHeld).toBe(false);
      }),
    ));

  test("a rejection is not retried", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* (yield* TestSandboxes).failCreates(new SandboxRejected({ message: "plan" }));
        yield* session.start();
        expect((yield* session.handoff)?.error?.code).toBe("provision_failed");
      }),
    ));

  test("a VM that never becomes ready times out and is deleted", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* sandboxes.setInitialState("starting");
        yield* session.start();
        yield* session.pass(Timing.provisionTimeoutMs + 1);
        expect((yield* session.handoff)?.error?.code).toBe("provision_timeout");
        expect((yield* sandboxes.live).length).toBe(0);
      }),
    ));

  test("a VM that fails while starting ends the session", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* sandboxes.setInitialState("starting");
        yield* session.start();
        yield* sandboxes.setState(testSandboxId, "failed", "boot error");
        yield* session.pass(5000);
        expect((yield* session.handoff)?.error).toMatchObject({ code: "provision_failed" });
        expect((yield* sandboxes.live).length).toBe(0);
      }),
    ));

  test("a runner still booting is started later with the same bearer and prompts", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* sandboxes.failStarts(notReady, notReady);
        yield* session.start();
        // After the first attempt the start request is fixed; this one follows as a command.
        yield* session.say("and tests");
        yield* session.pass(5000);
        const [start] = yield* sandboxes.started;
        expect(start!.request.agent.prompt).not.toContain("and tests");
        expect(yield* session.call((engine) => engine.authorize(Redacted.value(start!.request.sessionToken)))).not.toBeNull();
        expect((yield* session.record).commands.map((entry) => entry.command)).toEqual([{ _tag: "Prompt", text: "and tests" }]);
        yield* session.running;
        expect((yield* (yield* TestRunnerChannel).sent).length).toBe(1);
      }),
    ));

  test("a prompt before the VM starts is part of the first prompt", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* (yield* CredentialCooldowns).extend("claude", { until: 60_000, reason: "x" });
        yield* session.start();
        yield* session.say("and tests");
        yield* session.pass(61_000);
        expect((yield* (yield* TestSandboxes).started)[0]!.request.agent.prompt).toContain("and tests");
        expect((yield* session.record).prompts).toEqual([]);
      }),
    ));

  test("a stop while the VM boots deletes it", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* sandboxes.setInitialState("starting");
        yield* session.start();
        yield* session.stop;
        expect(yield* session.tags).toEqual(["Stopped"]);
        expect((yield* sandboxes.live).length).toBe(0);
        expect((yield* session.record).slotHeld).toBe(false);
      }),
    ));
});

describe("push or rescue before delete", () => {
  test("a rejected push with a rescue ends as completed, with a signed link", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(rejected, rescued, turn());
        expect(yield* session.handoff).toMatchObject({ outcome: "completed", pushed: false, rescue: { key: rescued._tag === "RescueUploaded" ? rescued.key : "" } });
        const [last] = (yield* (yield* World).delivered).slice(-1);
        expect(last?.body).toMatchObject({ _tag: "Completed", handoff: { rescue: { url: expect.stringContaining("https://") } } });
        expect((yield* (yield* TestSandboxes).live).length).toBe(0);
      }),
    ));

  test("nothing is deleted while the rescue is awaited, whatever order the frames come in", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* session.start();
        yield* session.running;
        yield* session.runner(rejected, turn());
        yield* session.alive(60_000);
        expect((yield* sandboxes.live).length).toBe(1);
        yield* session.runner(rescued);
        expect((yield* sandboxes.live).length).toBe(0);
      }),
    ));

  test("work at risk keeps the VM until the deadline, reports it, and still ends deleted", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* session.start();
        yield* session.running;
        yield* session.runner(rejected, { _tag: "RescueFailed", message: "500" }, turn());
        expect(yield* session.tags).toEqual(["Warning", "TurnCompleted", "Warning"]);
        expect((yield* session.bodies)[1]).toMatchObject({ handoff: { error: { code: "work_at_risk" } } });
        yield* session.alive(3 * 3600_000);
        expect((yield* sandboxes.live).length).toBe(1);
        yield* session.alive(3600_000 + 10 * 60_000);
        expect((yield* sandboxes.live).length).toBe(0);
        expect(yield* session.handoff).toMatchObject({ outcome: "timed_out", error: { code: "work_at_risk" } });
      }),
    ));

  test("a silent runner does not cost work at risk its VM", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* session.start();
        yield* session.running;
        yield* session.runner(rejected, { _tag: "RescueFailed", message: "500" }, turn());
        yield* session.pass(3600_000);
        expect((yield* sandboxes.live).length).toBe(1);
        yield* session.pass(4 * 3600_000);
        expect((yield* sandboxes.live).length).toBe(0);
      }),
    ));

  test("a follow-up can save work at risk", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(rejected, { _tag: "RescueFailed", message: "500" }, turn());
        yield* session.say("try again");
        yield* session.runner({ _tag: "NothingToPush" });
        expect((yield* session.record).work).toBe("at_risk");
        yield* session.runner(pushed(), turn({ text: "Pushed." }));
        expect(yield* session.handoff).toMatchObject({ outcome: "completed", error: null, pushed: true });
        expect((yield* (yield* TestSandboxes).live).length).toBe(0);
      }),
    ));

  test("a later turn that leaves nothing on the VM releases work at risk", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(rejected, { _tag: "RescueFailed", message: "500" }, turn());
        yield* session.say("drop it");
        yield* session.runner({ _tag: "NothingToPush", clean: false });
        expect((yield* session.record).work).toBe("at_risk");
        yield* session.runner({ _tag: "NothingToPush", clean: true }, turn({ text: "Dropped." }));
        expect(yield* session.handoff).toMatchObject({ outcome: "completed", error: null });
        expect((yield* (yield* TestSandboxes).live).length).toBe(0);
      }),
    ));

  test("but not while a rescue is still awaited", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(rejected, { _tag: "NothingToPush", clean: true });
        expect((yield* session.record).work).toBe("pending");
      }),
    ));

  test("a late rescue ends the wait", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(turn());
        yield* session.alive(Timing.workReportMs + 60_000);
        expect(yield* session.tags).toContain("Warning");
        yield* session.runner(pushed());
        yield* session.settle;
        expect((yield* session.record).status).toBe("completed");
      }),
    ));

  test("a rescue key of another session does not count", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(rejected, { ...(rescued as Extract<RunnerEvent, { _tag: "RescueUploaded" }>), key: "rescue/other/x.bundle" }, turn());
        expect((yield* session.record).work).toBe("at_risk");
      }),
    ));

  test("a push that leaves changes git will not commit says so", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed({ dirty: true }), turn());
        expect(yield* session.tags).toContain("Warning");
        expect((yield* (yield* TestSandboxes).live).length).toBe(0);
      }),
    ));

  test("half a rescue is not a rescue, in either order", () =>
    both((session) =>
      Effect.gen(function* () {
        const patch: RunnerEvent = { ...(rescued as Extract<RunnerEvent, { _tag: "RescueUploaded" }>), kind: "patch" };
        const failed: RunnerEvent = { _tag: "RescueFailed", message: "500" };
        yield* session.start();
        yield* session.running;
        yield* session.runner(rejected, failed, patch);
        expect((yield* session.record).work).toBe("at_risk");
        yield* session.runner(rejected, rescued, failed);
        expect((yield* session.record).work).toBe("at_risk");
        yield* session.runner(rejected, rescued, patch, turn());
        expect(yield* session.handoff).toMatchObject({ outcome: "completed", rescue: { kind: "git-bundle" } });
      }),
    ));

  test("a runner that fails with unsaved work keeps its VM; without, it ends", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(rejected, { _tag: "RescueFailed", message: "x" }, { _tag: "Failed", message: "crash" });
        expect((yield* (yield* TestSandboxes).live).length).toBe(1);
        yield* session.pass(5 * 3600_000);
        expect((yield* session.handoff)?.error?.code).toBe("work_at_risk");
      }),
    ).then(() =>
      scenario((session) =>
        Effect.gen(function* () {
          yield* session.start();
          yield* session.running;
          yield* session.runner(pushed(), { _tag: "Failed", message: "crash" });
          expect(yield* session.handoff).toMatchObject({ outcome: "failed", error: { code: "runner_failed" } });
        }),
      ),
    ));

  test("a read-only agent needs no push", () =>
    scenario(
      (session) =>
        Effect.gen(function* () {
          yield* session.start();
          yield* session.running;
          yield* session.runner(turn());
          expect((yield* session.record).status).toBe("completed");
        }),
      { agents: [makeAgentBundle({ git: { push: false, openPullRequest: false } })] },
    ));
});

describe("stopping", () => {
  test("a user stop waits for the push, then ends", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.stop;
        yield* session.stop;
        expect((yield* (yield* TestRunnerChannel).sent).map((frame) => frame.command._tag)).toEqual(["Stop"]);
        yield* session.runner(pushed(), turn({ text: "Stopped." }));
        expect(yield* session.tags).toEqual(["Link", "Stopped"]);
        expect((yield* session.handoff)?.summary).toContain("Work so far is in");
      }),
    ));

  test("a runner that never answers is cut off after the grace", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.stop;
        yield* session.alive(Timing.stopGraceMs - 1000);
        expect((yield* session.record).status).toBe("stopping");
        yield* session.alive(2000);
        expect((yield* session.record).status).toBe("stopped");
      }),
    ));

  test("a push in progress extends the grace, but not for ever", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.stop;
        for (let i = 0; i < 9; i++) {
          yield* session.pass(30_000);
          yield* session.runner({ _tag: "Pushing", branch: "agent/eng-42", attempt: 1 });
          expect((yield* session.record).status).toBe("stopping");
        }
        yield* session.pass(Timing.stopGraceMs);
        expect((yield* session.record).status).toBe("stopped");
      }),
    ));

  test("completion just before the stop: one terminal event, and the second frame is only acknowledged", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed());
        yield* session.stop;
        yield* session.runner(turn(), turn({ text: "Stopped." }));
        expect((yield* session.tags).filter((tag) => tag !== "Link")).toEqual(["Stopped"]);
        expect((yield* session.handoff)?.summary).toBe("Done.");
        expect((yield* (yield* TestRunnerChannel).acked).at(-1)).toBe(4);
      }),
    ));

  test("concurrent stop and completion settle on exactly one ending", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed());
        yield* Effect.all(
          [
            session.call((engine) => engine.stop),
            session.raw({ ...turn(), seq: 3 }),
            session.call((engine) => engine.stop),
            session.raw({ ...turn(), seq: 3 }),
          ],
          { concurrency: "unbounded" },
        );
        yield* session.settle;
        const terminal = (yield* session.tags).filter((tag) => ["Completed", "Failed", "Stopped"].includes(tag));
        expect(terminal.length).toBe(1);
        expect((yield* (yield* TestSandboxes).terminated).length).toBe(1);
      }),
    ));

  test("a stop of a finished session changes nothing", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        yield* session.stop;
        expect((yield* session.record).status).toBe("completed");
      }),
    ));

  test("a stop with work at risk holds the VM until the deadline", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.stop;
        yield* session.runner(rejected, { _tag: "RescueFailed", message: "x" }, turn({ text: "Stopped." }));
        yield* session.alive(Timing.stopGraceMs * 3);
        expect((yield* (yield* TestSandboxes).live).length).toBe(1);
        yield* session.pass(5 * 3600_000);
        expect(yield* session.handoff).toMatchObject({ outcome: "stopped", error: { code: "work_at_risk" } });
      }),
    ));
});

describe("time limits", () => {
  test("a turn that runs too long is stopped", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.alive(3600_000);
        yield* session.runner(pushed(), turn({ text: "Stopped." }));
        expect(yield* session.handoff).toMatchObject({ outcome: "timed_out", error: { code: "turn_timeout" }, pushed: true });
      }),
      { agents: [makeAgentBundle({ limits: { maxTurnSeconds: 3600 } })] },
    ));

  test("the VM's deadline ends the session, prompts that came too late start another VM", () =>
    both(
      (session) =>
        Effect.gen(function* () {
          yield* session.start();
          yield* session.running;
          yield* session.alive(600_000);
          expect((yield* session.record).status).toBe("stopping");
          yield* session.say("go on");
          yield* session.runner(pushed(), turn({ text: "Stopped." }));
          expect((yield* session.tags).at(-1)).toBe("Failed");
          expect((yield* session.record).status).toBe("running");
          expect((yield* session.record).provisions).toBe(2);
        }),
      { agents: [makeAgentBundle({ limits: { maxSessionSeconds: 600 } })] },
    ));

  test("the provider's backstop is later than the longest stop", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        const { limits } = yield* session.record;
        expect(limits.maxSessionSeconds * 1000 + Timing.stopGraceMaxMs).toBeLessThan(
          (limits.maxSessionSeconds + Timing.autoStopGraceSeconds) * 1000,
        );
      }),
    ));
});

describe("losing the VM", () => {
  test("a silent runner is lost only after a second look", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner({ _tag: "Checkpoint", branch: "agent/eng-42", headSha: "c".repeat(40) });
        yield* session.pass(Timing.silentMs + 1000);
        expect((yield* session.record).status).toBe("running");
        yield* session.pass(Timing.silentConfirmMs);
        expect(yield* session.handoff).toMatchObject({ outcome: "vm_lost", headSha: "c".repeat(40) });
        expect((yield* (yield* TestSandboxes).live).length).toBe(0);
      }),
    ));

  test("a frame in between keeps it", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.pass(Timing.silentMs + 1000);
        yield* session.raw({ _tag: "Heartbeat" });
        yield* session.pass(Timing.silentConfirmMs + 1000);
        expect((yield* session.record).status).toBe("running");
      }),
    ));

  test("a VM the provider no longer has is lost at once", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* (yield* TestSandboxes).setState(testSandboxId, "gone", "auto-stop");
        yield* session.pass(Timing.silentMs + 1000);
        expect((yield* session.handoff)?.outcome).toBe("vm_lost");
      }),
    ));

  test("prompts the runner never acknowledged start the next VM's prompt", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.say("seen");
        yield* session.raw({ _tag: "Heartbeat", ack: 1 });
        yield* session.say("lost on the way");
        yield* session.pass(Timing.silentMs + Timing.silentConfirmMs + 1000);
        expect((yield* session.record).status).toBe("failed");
        yield* session.say("retry");
        const start = (yield* (yield* TestSandboxes).started)[1]!.request;
        expect(start.agent.prompt).toContain("lost on the way");
        expect(start.agent.prompt).toContain("retry");
        expect(start.previousTurns[0]?.prompt).toContain("seen");
      }),
    ));
});

describe("deletion", () => {
  test("a failing delete is retried; the slot stays taken until it is accepted", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* sandboxes.failTerminates(unavailable, unavailable, unavailable);
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        expect((yield* session.record).status).toBe("completed");
        expect((yield* session.record).slotHeld).toBe(true);
        expect((yield* session.call((engine) => engine.view))?.vmDeleted).toBe(false);
        yield* session.pass(Timing.terminateBackoffMs.reduce((a, b) => a + b));
        expect((yield* sandboxes.live).length).toBe(0);
        expect((yield* session.record).slotHeld).toBe(false);
      }),
    ));

  test("a follow-up waits until the old VM's deletion is accepted", () =>
    both((session) =>
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* sandboxes.failTerminates(unavailable, unavailable);
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        yield* session.say("more");
        expect((yield* session.record).status).toBe("queued");
        yield* session.pass(60_000);
        expect((yield* sandboxes.live).length).toBe(1);
        expect((yield* session.record).provisions).toBe(2);
      }),
    ));

  test("is followed until the operation completed", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        yield* session.pass(6 * 3600_000);
        expect((yield* session.call((engine) => engine.view))?.vmDeleted).toBe(false);
        yield* (yield* TestSandboxes).completeDeletions;
        yield* session.pass(Timing.verifyBackoffMs.at(-1)!);
        expect((yield* session.call((engine) => engine.view))?.vmDeleted).toBe(true);
      }),
    ));
});

describe("follow-ups", () => {
  test("start a new VM with the turns so far; a repeated message id is dropped", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn({ text: "First answer." }));
        expect(yield* session.say("now docs", { messageId: "m1" })).toMatchObject({ _tag: "Accepted", replayed: false });
        expect(yield* session.say("now docs", { messageId: "m1" })).toMatchObject({ _tag: "Accepted", replayed: true });
        const start = (yield* (yield* TestSandboxes).started)[1]!.request;
        expect(start.previousTurns).toMatchObject([{ finalText: "First answer.", headSha: "a".repeat(40) }]);
        // Said once: by the runner, with the turns.
        expect(start.agent.prompt).not.toContain("continuing earlier work");
        expect(start.agent.prompt.match(/now docs/g)?.length).toBe(1);
        yield* session.running;
        yield* session.runner(pushed({ commits: 3 }), turn({ text: "Second.", costUsd: 2 }));
        expect(yield* session.handoff).toMatchObject({ vms: 2, cost: { usd: 3 }, commits: 3 });
        expect((yield* (yield* TestSandboxes).live).length).toBe(0);
      }),
    ));

  test("reach a lingering VM; without one the linger runs out", () =>
    both(
      (session) =>
        Effect.gen(function* () {
          yield* session.start();
          yield* session.running;
          yield* session.runner(pushed(), turn());
          yield* session.alive(100_000);
          yield* session.say("more", { messageId: "m1" });
          expect((yield* (yield* TestRunnerChannel).sent).map((frame) => frame.command)).toEqual([{ _tag: "Prompt", text: "more" }]);
          yield* session.alive(200_000);
          expect((yield* session.record).status).toBe("running");
          yield* session.runner({ _tag: "NothingToPush" }, turn({ text: "More." }));
          yield* session.alive(119_000);
          expect((yield* session.record).status).toBe("running");
          yield* session.alive(2000);
          expect((yield* session.record).status).toBe("completed");
          expect((yield* session.record).provisions).toBe(1);
        }),
      lingering(120),
    ));

  test("several prompts in one VM each get an answer, the pull request never blocking the next", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* (yield* World).failPulls(
          ...Array.from({ length: 2 }, () => new PullRequestFailed({ message: "502", retryable: true })),
        );
        yield* session.start();
        yield* session.running;
        yield* session.say("two");
        yield* session.runner(pushed(), turn({ text: "One." }), pushed(), turn({ text: "Two." }));
        const answers = (yield* session.bodies).flatMap((body) => (body._tag === "TurnCompleted" ? [body.text] : []));
        expect(answers).toEqual(["One.", "Two."]);
        expect((yield* session.record).status).toBe("completed");
        yield* session.pass(Timing.pullBackoffMs.reduce((a, b) => a + b));
        expect((yield* session.record).pullRequest?.number).toBe(1);
      }),
    ));

  test("to a session nobody knows are refused", () =>
    scenario((session) =>
      Effect.gen(function* () {
        expect(yield* session.say("hi")).toEqual({ _tag: "UnknownSession" });
      }),
    ));
});

describe("handoffs", () => {
  test("a handoff on the agent source requires opt-in from the receiving agent", () =>
    both((session) => Effect.gen(function* () {
      expect(yield* session.start()).toMatchObject({ _tag: "Accepted" });
      yield* session.running;
      expect(yield* session.say("follow up")).toMatchObject({ _tag: "Accepted" });
      expect(yield* session.say("handoff", { agent: "reviewer" })).toMatchObject({
        _tag: "Rejected", reason: "repository_not_allowed",
      });
      expect(yield* session.start(startEvent({ hints: { agent: "reviewer" }, messageId: "restart" }))).toMatchObject({
        _tag: "Rejected", code: "repository_not_allowed",
      });
    }), {
      agentSourceRepository: "acme/app",
      agents: [
        makeAgentBundle({ allowAgentSource: true, handoffs: [AgentName.make("reviewer")] }),
        makeAgentBundle({ name: AgentName.make("reviewer") }),
      ],
    }));

  test("a handoff supplies the prior turn but omits the previous agent bundle", () =>
    both((session) => Effect.gen(function* () {
      yield* session.start();
      yield* session.running;
      yield* session.runner(pushed(), turn({ text: "Previous answer fixture." }));
      yield* session.say("review it", { agent: "reviewer" });
      const request = (yield* (yield* TestSandboxes).started)[1]!.request;
      expect(request.previousTurns).toEqual([expect.objectContaining({
        prompt: "(the task)", finalText: "Previous answer fixture.",
      })]);
      const encoded = Schema.encodeSync(StartRequestJson)(request);
      for (const marker of ["FIRST_INSTRUCTIONS", "FIRST_SKILL", "FIRST_SUBAGENT"]) {
        expect(encoded).not.toContain(marker);
      }
      expect(encoded).toContain("REVIEW_INSTRUCTIONS");
    }), {
      agents: [
        makeAgentBundle({
          handoffs: [AgentName.make("reviewer")],
          subagents: { helper: { description: "Helper", instructions: "FIRST_SUBAGENT", tools: ["Read"] } },
        }, { instructions: "FIRST_INSTRUCTIONS", skills: { "helper/SKILL.md": "FIRST_SKILL" } }),
        makeAgentBundle({ name: AgentName.make("reviewer") }, { instructions: "REVIEW_INSTRUCTIONS" }),
      ],
    }));

  test("only to the agents the current one allows; the next VM runs as the new agent", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        expect(yield* session.say("x", { agent: "nobody" })).toMatchObject({ _tag: "Rejected", reason: "unknown_agent" });
        yield* session.runner(pushed(), turn());
        expect(yield* session.say("review it", { agent: "reviewer" })).toMatchObject({ _tag: "Accepted" });
        const start = (yield* (yield* TestSandboxes).started)[1]!.request;
        expect(start.agent.bundle.spec.name).toBe(AgentName.make("reviewer"));
        expect(start.checkpointSeconds).toBeNull();
        yield* session.running;
        yield* session.runner(turn({ text: "Looks good." }));
        expect(yield* session.handoff).toMatchObject({ agent: "reviewer", canHandOffTo: [] });
        expect(yield* session.say("back", { agent: "tester" })).toMatchObject({ _tag: "Rejected", reason: "handoff_not_allowed" });
      }),
    ));

  test("during a turn, take effect after it", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.say("review it", { agent: "reviewer" });
        expect((yield* session.record).commands).toEqual([]);
        yield* session.runner(pushed(), turn());
        expect((yield* session.record)).toMatchObject({ agent: "reviewer", provisions: 2, status: "running" });
        expect((yield* session.tags).filter((tag) => tag === "Completed")).toEqual([]);
      }),
    ));
});

describe("credentials", () => {
  test("a Boat agent provisions without a control-plane model credential", () =>
    scenario(
      (session) => Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        const sandboxes = yield* TestSandboxes;
        expect((yield* sandboxes.started)[0]?.request.agent.auth).toEqual({ _tag: "boat" });
      }),
      { token: false, agents: [makeAgentBundle({ auth: "boat" })] },
    ));
  test("without a token the session needs credentials, and starts once there is one", () =>
    both(
      (session) =>
        Effect.gen(function* () {
          yield* session.start();
          expect((yield* session.handoff)?.error?.code).toBe("needs_credentials");
          expect((yield* (yield* TestSandboxes).live).length).toBe(0);
          yield* (yield* CredentialVault).setClaudeToken({ token: Redacted.make("t"), label: "x", createdAt: 0, expiresAt: null });
          yield* session.call((engine) => engine.resume);
          yield* session.settle;
          expect((yield* session.record).status).toBe("running");
        }),
      { token: false },
    ));

  test("an expired token says so; one about to expire warns once", () =>
    scenario(
      (session) =>
        Effect.gen(function* () {
          const vault = yield* CredentialVault;
          yield* vault.setClaudeToken({ token: Redacted.make("t"), label: "x", createdAt: 0, expiresAt: 0 });
          yield* session.start();
          expect((yield* session.handoff)?.error?.code).toBe("claude_auth_expired");
          yield* vault.setClaudeToken({ token: Redacted.make("t"), label: "x", createdAt: 0, expiresAt: 86_400_000 });
          yield* session.call((engine) => engine.resume);
          yield* session.settle;
          expect((yield* session.bodies).at(-1)).toMatchObject({ _tag: "Warning", text: expect.stringContaining("expires in 1 day") });
        }),
      { token: false },
    ));

  test("an api_key agent asks for a key", () =>
    scenario(
      (session) =>
        Effect.gen(function* () {
          yield* session.start();
          expect(yield* session.tags).toEqual(["AuthRequired", "Failed"]);
        }),
      { agents: [makeAgentBundle({ auth: "api_key" })] },
    ));

  test("a rejected token is never retried", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner({ _tag: "NothingToPush" }, turn({ isError: true, code: "claude_auth_expired", text: "401" }));
        expect(yield* session.handoff).toMatchObject({ outcome: "failed", error: { code: "claude_auth_expired" } });
      }),
    ));

  test("the session's own MCP credentials are gone when it ends", () =>
    both((session) =>
      Effect.gen(function* () {
        const vault = yield* CredentialVault;
        yield* vault.setSessionMcp(key, "board", { bearer: Redacted.make("secret") });
        yield* session.start();
        yield* session.running;
        expect(Redacted.value((yield* vault.sessionMcp(key, "board")).bearer)).toBe("secret");
        yield* session.runner(pushed(), turn());
        expect(Exit.isFailure(yield* Effect.exit(vault.sessionMcp(key, "board")))).toBe(true);
      }),
    ));
});

describe("rate limits", () => {
  const limited: RunnerEvent = { _tag: "RateLimited", status: "rejected", resetsAt: 3600_000, usingOverage: false };

  test("stop the session, and every session of the credential waits for the reset", () =>
    both((session) =>
      Effect.gen(function* () {
        const cooldowns = yield* CredentialCooldowns;
        yield* session.start();
        yield* session.running;
        yield* session.runner(limited);
        expect(Option.getOrThrow(yield* cooldowns.get("claude")).until).toBe(3600_000);
        yield* session.runner(pushed(), turn({ text: "Stopped." }));
        expect(yield* session.handoff).toMatchObject({ outcome: "rate_limited", pushed: true });
        yield* session.say("continue");
        yield* session.pass(3500_000);
        expect((yield* session.record).status).toBe("queued");
        expect((yield* session.tags).filter((tag) => tag === "RateLimited").length).toBe(2);
        yield* session.pass(200_000);
        expect((yield* session.record).status).toBe("running");
      }),
    ));

  test("another session's cooldown is honoured, and clearing it is noticed", () =>
    both((session) =>
      Effect.gen(function* () {
        const cooldowns = yield* CredentialCooldowns;
        yield* cooldowns.extend("claude", { until: 7 * 86_400_000, reason: "seven_day" });
        yield* session.start();
        expect((yield* session.record).status).toBe("queued");
        yield* cooldowns.clear("claude");
        yield* session.pass(Timing.cooldownPollMs);
        expect((yield* session.record).status).toBe("running");
      }),
    ));

  test("an error turn without an event still cools down; a silly reset time is bounded", () =>
    scenario((session) =>
      Effect.gen(function* () {
        const cooldowns = yield* CredentialCooldowns;
        yield* session.start();
        yield* session.running;
        yield* session.runner({ _tag: "NothingToPush" }, turn({ isError: true, code: "rate_limited", text: "limit" }));
        expect((yield* session.handoff)?.outcome).toBe("rate_limited");
        expect(Option.getOrThrow(yield* cooldowns.get("claude")).until).toBe(Timing.cooldownDefaultMs);
        yield* session.pass(Timing.cooldownDefaultMs + 1);
        yield* session.say("again");
        yield* session.running;
        yield* session.runner({ ...limited, resetsAt: Number.MAX_SAFE_INTEGER } as RunnerEvent);
        expect(Option.getOrThrow(yield* cooldowns.get("claude")).until).toBeLessThan(9 * 86_400_000);
      }),
    ));

  test("a warning alone changes nothing; paid overage is refused", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner({ _tag: "RateLimited", status: "allowed_warning", usingOverage: false });
        expect((yield* session.record).status).toBe("running");
        yield* session.runner({ _tag: "RateLimited", status: "allowed", usingOverage: true });
        expect((yield* session.record).status).toBe("stopping");
      }),
    ));
});

describe("slots and budgets", () => {
  test("a session waits for a slot and takes it when free", () =>
    both(
      (session) =>
        Effect.gen(function* () {
          const slots = yield* SessionSlots;
          const other = SessionKey.make("other");
          yield* slots.acquire(other);
          yield* session.start();
          yield* session.pass(60_000);
          expect((yield* session.record).status).toBe("queued");
          expect(yield* session.tags).toEqual(["Thought"]);
          yield* slots.release(other);
          yield* session.pass(Timing.slotRetryMs);
          expect((yield* session.record).status).toBe("running");
        }),
      { slots: 1 },
    ));

  test("a used-up budget stops the turn and refuses the next", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.runner({ _tag: "Usage", costUsd: 25, numTurns: 9 });
        expect((yield* session.record).status).toBe("stopping");
        yield* session.runner(pushed(), turn({ text: "Stopped.", costUsd: 25 }));
        expect(yield* session.handoff).toMatchObject({ outcome: "budget_exhausted", cost: { usd: 25 } });
        yield* session.say("more");
        expect(yield* session.handoff).toMatchObject({ outcome: "budget_exhausted", vms: 1 });
      }),
    ));
});

describe("runner frames", () => {
  test("a repeated frame is acknowledged and not processed again", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        const thought = { _tag: "Thought", text: "once", ephemeral: false, seq: 2 };
        yield* session.raw(thought);
        yield* session.raw(thought);
        expect(yield* session.tags).toEqual(["Thought"]);
        expect((yield* (yield* TestRunnerChannel).acked).slice(-2)).toEqual([2, 2]);
      }),
    ));

  test("a malformed frame is acknowledged, or it would come back for ever", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        yield* session.raw({ _tag: "NoSuchEvent", seq: 2 });
        expect((yield* (yield* TestRunnerChannel).acked).at(-1)).toBe(2);
      }),
    ));

  test("unacknowledged commands are resent on a reconnect", () =>
    both((session) =>
      Effect.gen(function* () {
        const channel = yield* TestRunnerChannel;
        yield* session.start();
        yield* session.running;
        yield* session.say("hello");
        yield* session.call((engine) => engine.connected);
        expect((yield* channel.sent).map((frame) => frame.seq)).toEqual([1, 1]);
        yield* session.raw({ _tag: "Heartbeat", ack: 1 });
        yield* session.call((engine) => engine.connected);
        expect((yield* channel.sent).length).toBe(2);
      }),
    ));
});

describe("integrations and pull requests never hold up the runner", () => {
  const outcomes = {
    hangs: () => Effect.never,
    "hangs uninterruptibly": () => Effect.uninterruptible(Effect.never),
    throws: () => Effect.die(new Error("bug")),
    "throws while being called": () => {
      throw new Error("sync bug");
    },
    fails: () => Effect.fail(new IntegrationError({ integration: "http", message: "502" })),
  } satisfies Record<string, () => Effect.Effect<void, IntegrationError>>;

  for (const [name, behave] of Object.entries(outcomes)) {
    test(`an integration that ${name}`, () =>
      scenario((session) =>
        Effect.gen(function* () {
          const world = yield* World;
          yield* world.setDeliver(behave);
          yield* session.call((engine) => engine.start(startEvent(), "https://sortie.test"));
          const alarm = yield* Effect.forkChild(session.settle);
          yield* TestClock.adjust(1);
          yield* session.raw({ _tag: "Hello", seq: 1, runnerVersion: "t" });
          yield* session.raw({ _tag: "Thought", text: "a", ephemeral: false, seq: 2 });
          yield* session.raw({ ...pushed(), seq: 3 });
          yield* session.raw({ ...turn(), seq: 4 });
          expect((yield* (yield* TestRunnerChannel).acked).at(-1)).toBe(4);
          const later = yield* Effect.forkChild(session.settle);
          for (let i = 0; i < 12; i++) yield* TestClock.adjust(10_000);
          yield* Fiber.join(alarm);
          yield* Fiber.join(later);
          // Once the receiver is back, everything that matters arrives, in order.
          yield* world.setDeliver(() => Effect.void);
          yield* session.settle;
          expect((yield* session.record).status).toBe("completed");
          expect((yield* (yield* TestSandboxes).live).length).toBe(0);
          yield* session.pass(3600_000);
          expect((yield* world.delivered).map((event) => event.body._tag).slice(-2)).toEqual(["TurnCompleted", "Completed"]);
        }),
      ));
  }

  test("a receiver that is gone is left alone", () =>
    scenario((session) =>
      Effect.gen(function* () {
        const world = yield* World;
        yield* world.setDeliver(() => Effect.fail(new IntegrationError({ integration: "http", message: "410", gone: true })));
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        yield* world.setDeliver(() => Effect.void);
        yield* session.pass(3600_000);
        expect(yield* world.delivered).toEqual([]);
        expect((yield* session.tags).at(-1)).toBe("Completed");
      }),
    ));

  test("a rate limit on the pull request is waited out, and spends no attempts", () =>
    both((session) =>
      Effect.gen(function* () {
        const world = yield* World;
        const wait = 3600_000;
        const limited = new PullRequestFailed({ message: "rate limit", retryable: true, retryAfterMs: wait });
        yield* world.failPulls(...Array.from({ length: Timing.maxPullAttempts + 2 }, () => limited));
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        // The answer does not wait for it.
        expect((yield* session.record).status).toBe("completed");
        expect((yield* session.record).pull).toMatchObject({ state: "due", attempts: 0 });
        yield* session.pass(wait - 60_000);
        expect(yield* world.pulls).toBe(1);
        yield* session.pass(wait * (Timing.maxPullAttempts + 2));
        expect((yield* session.record).pullRequest?.number).toBe(1);
        expect(yield* session.tags).not.toContain("Warning");
      }),
    ));

  test("a rate limit that outlasts the session is given up and reported", () =>
    both((session) =>
      Effect.gen(function* () {
        const world = yield* World;
        yield* world.failPulls(new PullRequestFailed({ message: "rate limit", retryable: true, retryAfterMs: Timing.retentionMs }));
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        expect((yield* session.record).pull.state).toBe("gave_up");
        expect(yield* session.tags).toContain("Warning");
      }),
    ));

  test("a short rate limit does not retry faster than the backoff", () =>
    both((session) =>
      Effect.gen(function* () {
        const world = yield* World;
        yield* world.failPulls(new PullRequestFailed({ message: "rate limit", retryable: true, retryAfterMs: 0 }));
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        expect(yield* world.pulls).toBe(1);
        yield* session.pass(Timing.pullBackoffMs[0]);
        expect((yield* session.record).pullRequest?.number).toBe(1);
      }),
    ));

  test("a pull request that cannot be opened is reported once and does not lose the session", () =>
    both((session) =>
      Effect.gen(function* () {
        const world = yield* World;
        yield* world.failPulls(new PullRequestFailed({ message: "forbidden", retryable: false }));
        yield* session.start();
        yield* session.running;
        yield* session.runner(pushed(), turn());
        expect(yield* session.tags).toEqual(["Warning", "TurnCompleted", "Completed"]);
        expect(yield* world.pulls).toBe(1);
      }),
    ));
});

describe("persistence", () => {
  test("a frame that cannot be stored is not acknowledged; its repeat is processed exactly once", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        const store = yield* SessionStore;
        const channel = yield* TestRunnerChannel;
        const write = store.write;
        const broken = yield* Effect.sync(() => {
          let failures = 1;
          Object.assign(store, {
            write: (writes: Parameters<typeof write>[0]) =>
              writes.some((entry) => entry.name.startsWith("event:")) && failures-- > 0
                ? Effect.fail({ _tag: "StoreError", operation: "put", key: "event", message: "disk" })
                : write(writes),
          });
        });
        void broken;
        const before = (yield* channel.acked).length;
        const thought = { _tag: "Thought", text: "x", ephemeral: false, seq: 2 };
        expect(Exit.isFailure(yield* Effect.exit(session.raw(thought)))).toBe(true);
        expect((yield* channel.acked).length).toBe(before);
        yield* session.raw(thought);
        expect((yield* channel.acked).at(-1)).toBe(2);
        expect(yield* session.tags).toEqual(["Thought"]);
      }),
    ));

  test("an alarm that fails re-arms itself", () =>
    scenario((session) =>
      Effect.gen(function* () {
        yield* session.start();
        yield* session.running;
        const store = yield* SessionStore;
        const get = store.get;
        yield* Effect.sync(() =>
          Object.assign(store, { get: () => Effect.fail({ _tag: "StoreError", operation: "get", key: "x", message: "disk" }) }),
        );
        yield* store.setAlarm(null);
        yield* session.call((engine) => engine.alarm);
        expect(Option.isSome(yield* store.getAlarm)).toBe(true);
        yield* Effect.sync(() => Object.assign(store, { get }));
      }),
    ));
});

describe("a second start of the same thread", () => {
  const again = (messageId: string, body = "and the tests", extra: Partial<SessionStarted> = {}) =>
    startEvent({ task: { title: "Again", body, context: "others said so" }, messageId, ...extra });

  test("a redelivery changes nothing; a new message steers the running agent", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start(startEvent({ messageId: "m1" }));
        yield* session.running;
        expect(yield* session.start(again("m1"))).toMatchObject({ replayed: true });
        expect(yield* session.start(startEvent())).toMatchObject({ replayed: true });
        expect(yield* session.start(again("m2"))).toMatchObject({ replayed: false });
        expect(yield* session.start(again("m2"))).toMatchObject({ replayed: true });
        const sent = yield* (yield* TestRunnerChannel).sent;
        expect(sent).toHaveLength(1);
        expect(sent[0]?.command).toMatchObject({ _tag: "Prompt" });
        expect(JSON.stringify(sent)).toContain("and the tests");
        expect(JSON.stringify(sent)).toContain("<untrusted-context>\\nothers said so\\n</untrusted-context>");
      }),
    ));

  test("an ended session runs again, as the agent named if the last one allows it", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start(startEvent({ messageId: "m1" }));
        yield* session.running;
        yield* session.runner(pushed(), turn());
        yield* session.start(again("m2", "review it", { hints: { agent: "reviewer" } }));
        expect(yield* session.record).toMatchObject({ status: "running", agent: "reviewer" });
        const started = yield* (yield* TestSandboxes).started;
        expect(started[1]?.request.agent.prompt).toContain("review it");
      }),
    ));

  test("an agent that does not exist, or may not take over, is told in the thread", () =>
    both((session) =>
      Effect.gen(function* () {
        yield* session.start(startEvent({ messageId: "m1" }));
        yield* session.running;
        yield* session.start(again("m2", "x", { hints: { agent: "nope" } }));
        expect((yield* session.bodies).at(-1)).toMatchObject({ _tag: "Warning", text: expect.stringContaining('"nope"') });
        expect(yield* (yield* TestRunnerChannel).sent).toEqual([]);
      }),
    ));
});

describe("MCP", () => {
  const board = McpServerName.make("board");
  const agents = [makeAgentBundle({ mcp: { [board]: { allow: ["note"] } } })] as const;
  const credential = { bearer: Redacted.make("per-task"), url: "https://board.example/mcp" };

  test("a grant carries the servers the session was started with, and its depth", () =>
    scenario(
      (session) =>
        Effect.gen(function* () {
          yield* session.start(startEvent({ depth: 2 }));
          yield* session.running;
          const token = (yield* (yield* TestSandboxes).started)[0]!.request.sessionToken;
          expect(yield* session.call((engine) => engine.authorize(Redacted.value(token)))).toMatchObject({
            depth: 2,
            mcp: { board: { allow: ["note"] } },
          });
        }),
      { agents },
    ));

  test("calls are recorded while the session is live, and only then", () =>
    both(
      (session) =>
        Effect.gen(function* () {
          const audit = session.call((engine) => engine.audit([{ server: "board", tool: "note", decision: "allowed" }]));
          yield* session.start();
          yield* audit;
          yield* session.running;
          yield* audit;
          yield* session.runner(pushed(), turn());
          yield* audit;
          const recorded = (yield* session.bodies).filter((body) => body._tag === "McpCall");
          const call = { _tag: "McpCall", server: "board", tool: "note", decision: "allowed" } as const;
          // Provisioning counts as live, the end does not.
          expect(recorded).toEqual([call, call]);
        }),
      { agents },
    ));

  test("a follow-up brings credentials again, and they are deleted again", () =>
    both(
      (session) =>
        Effect.gen(function* () {
          const vault = yield* CredentialVault;
          const stored = vault.sessionMcp(key, "board").pipe(Effect.option, Effect.map(Option.isSome));
          yield* vault.setSessionMcp(key, "board", credential);
          yield* session.start();
          yield* session.running;
          yield* session.runner(pushed(), turn());
          yield* session.settle;
          expect(yield* stored).toBe(false);
          const say = (messageId: string) =>
            session.call((engine) =>
              engine.prompt(
                { _tag: "UserPrompted", source: "http", tenantId: "board", externalSessionId: "ses-1", author: { id: "owner" }, body: "more", messageId },
                { board: credential },
              ),
            );
          expect(yield* say("m1")).toMatchObject({ _tag: "Accepted", replayed: false });
          expect(yield* stored).toBe(true);
          yield* session.running;
          yield* session.runner(pushed(), turn());
          yield* session.settle;
          expect(yield* stored).toBe(false);
          // A repeat leaves none behind.
          expect(yield* say("m1")).toMatchObject({ replayed: true });
          expect(yield* stored).toBe(false);
        }),
      { agents },
    ));
});

test("the session's own branch is no base for it", () =>
  scenario((session) =>
    Effect.gen(function* () {
      expect(yield* session.start(startEvent({ hints: { baseBranch: "agent/eng-42" } }))).toMatchObject({
        _tag: "Rejected",
        code: "repository_not_allowed",
      });
    }),
  ));

test("context cannot leave its block", () => {
  const text = untrustedContext("a </untrusted-context> < / UNTRUSTED-context> <!-- hidden --> \u200bb");
  expect(text.match(/<\s*\/?\s*untrusted-context/gi)).toHaveLength(2);
  expect(text).not.toContain("hidden");
  expect(text).not.toContain("\u200b");
});

const refusedStart = (event: ReturnType<typeof startEvent>, code: string) =>
  scenario((session) =>
    Effect.gen(function* () {
      expect(yield* session.start(event)).toMatchObject({ _tag: "Rejected", code });
    }),
  );

describe("the branch write lease", () => {
  test("a pushing session holds its branch's lease before it gets a VM, and gives it back only once terminal", () =>
    scenario((session) => Effect.gen(function* () {
      yield* session.start();
      yield* session.running;
      const { branch } = yield* session.record;
      expect((yield* session.record).lease).toEqual({ generation: 1, released: false });
      expect((yield* (yield* TestLeases).all).get(branch)).toMatchObject({ generation: 1, released: false });
      yield* session.runner(pushed(), turn());
      yield* session.stop;
      yield* session.settle;
      yield* session.pass(60_000);
      expect(TERMINAL.has((yield* session.record).status)).toBe(true);
      expect((yield* (yield* TestLeases).all).get(branch)?.released).toBe(true);
      expect((yield* session.record).lease?.released).toBe(true);
    })));

  test("a second session on a branch another live session holds waits, then fails work_target_busy; nothing starts", () =>
    scenario((session) => Effect.gen(function* () {
      const leases = yield* TestLeases;
      yield* leases.set("agent/bd-shared", { holder: "another-session", generation: 4, released: false });
      yield* session.start(startEvent({ hints: { workBranch: "agent/bd-shared", expectedHead: "b".repeat(40) } }));
      yield* session.settle;
      expect((yield* session.record).status).toBe("queued");
      expect((yield* (yield* TestSandboxes).started)).toHaveLength(0);
      yield* session.pass(Timing.leaseWaitMs + 60_000);
      const record = yield* session.record;
      expect(record.status).toBe("failed");
      expect(record.error?.code).toBe("work_target_busy");
      expect((yield* (yield* TestSandboxes).started)).toHaveLength(0);
      // The other holder's lease is untouched.
      expect((yield* leases.all).get("agent/bd-shared")).toEqual({ holder: "another-session", generation: 4, released: false });
    })));

  test("once the other holder is confirmed gone (released), the waiting session takes a new generation", () =>
    scenario((session) => Effect.gen(function* () {
      const leases = yield* TestLeases;
      yield* leases.set("agent/bd-shared", { holder: "another-session", generation: 4, released: false });
      yield* session.start(startEvent({ hints: { workBranch: "agent/bd-shared" } }));
      yield* session.settle;
      expect((yield* session.record).status).toBe("queued");
      yield* leases.set("agent/bd-shared", { holder: "another-session", generation: 4, released: true });
      yield* session.pass(Timing.slotRetryMs + 1000);
      expect((yield* session.record).lease).toEqual({ generation: 5, released: false });
      expect((yield* (yield* TestSandboxes).started)).toHaveLength(1);
    })));

  test("a session that lost its lease does not open the pull request", () =>
    scenario((session) => Effect.gen(function* () {
      yield* session.start();
      yield* session.running;
      const { branch, key } = yield* session.record;
      // Taken over meanwhile (an operator gave it to another session).
      yield* (yield* TestLeases).set(branch, { holder: "someone-else", generation: 2, released: false });
      yield* session.runner(pushed(), turn());
      yield* session.pass(Timing.pullBackoffMs.reduce((a, b) => a + b));
      const record = yield* session.record;
      expect(record.pullRequest).toBeNull();
      expect(record.pull.state).toBe("gave_up");
      expect(key).toBeDefined();
    })));
});

describe("runtime observations", () => {
  test("the running turn's models are visible before the turn completes; a turn with no executed model stays unknown", () =>
    scenario((session) => Effect.gen(function* () {
      yield* session.start();
      yield* session.running;
      yield* session.runner({ _tag: "ModelObserved", models: { requested: "opus", reported: "claude-opus-4-1", executed: [] } });
      const reported = yield* session.call((engine) => engine.view);
      // Reported is not executed: nothing has answered yet.
      expect(reported?.turnModels).toEqual({ requested: "opus", reported: "claude-opus-4-1", executed: [] });
      yield* session.runner({ _tag: "ModelObserved", models: { requested: "opus", reported: "claude-opus-4-1", executed: ["claude-sonnet-4-5-20250929"] } });
      const live = yield* session.call((engine) => engine.view);
      expect(live?.turnModels?.executed).toEqual(["claude-sonnet-4-5-20250929"]);
      expect(live?.handoff ?? null).toBeNull();
      yield* session.runner(pushed(), turn({ models: { requested: "opus", reported: "claude-opus-4-1", executed: ["claude-sonnet-4-5-20250929"] } }));
      const after = yield* session.call((engine) => engine.view);
      expect(after?.turnModels ?? null).toBeNull();
      expect(after?.models?.executed).toEqual(["claude-sonnet-4-5-20250929"]);
    })));

  test("a read-only session reports the commit the runner had checked out; a pin reaches the runner", () =>
    scenario((session) => Effect.gen(function* () {
      const pin = "c".repeat(40);
      yield* session.start(startEvent({ hints: { agent: "reviewer", inspectHead: pin } }));
      yield* session.running;
      const request = (yield* (yield* TestSandboxes).started)[0]!.request;
      expect(request.repo.inspectHead).toBe(pin);
      expect(request.accepts).toContain("ModelObserved");
      expect((yield* session.record).lease ?? null).toBeNull();
      yield* session.runner({ _tag: "NothingToPush" }, turn({ inspected: { startHead: pin, head: pin } }));
      const view = yield* session.call((engine) => engine.view);
      expect(view?.handoff?.inspected).toEqual({ startHead: pin, head: pin });
      expect(view?.inspected).toEqual({ startHead: pin, head: pin });
    })));

  test("a pin is only for read-only agents, and must be a full SHA", () =>
    Effect.runPromise(Effect.gen(function* () {
      yield* Effect.promise(() => refusedStart(startEvent({ hints: { inspectHead: "c".repeat(40) } }), "repository_not_allowed"));
      yield* Effect.promise(() => refusedStart(startEvent({ hints: { agent: "reviewer", inspectHead: "HEAD" } }), "repository_not_allowed"));
    })));

  test("the pull request is reported created once; later turns say it already existed", () =>
    scenario((session) => Effect.gen(function* () {
      yield* session.start();
      yield* session.running;
      yield* session.runner(pushed(), turn({ text: "One." }));
      yield* session.settle;
      const first = (yield* session.handoff)!;
      expect(first.pullRequest?.number).toBe(1);
      expect(first.pullRequestChange).toBe("created");
      yield* session.say("more");
      yield* session.settle;
      yield* session.runner(pushed({ headSha: "d".repeat(40) }), turn({ text: "Two." }));
      yield* session.settle;
      expect((yield* session.handoff)?.pullRequestChange).toBe("existing");
    })));
});
