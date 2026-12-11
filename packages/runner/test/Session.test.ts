import type { StartRequest } from "@sortie/core";
import { makeAgentBundle, makeStartRequest } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { AgentAuthMismatch, AgentFailure, type AgentEvent } from "../src/AgentRunner.ts";
import { layerCheckpointer } from "../src/Checkpointer.ts";
import { Isolation, IsolationUnavailable } from "../src/Isolation.ts";
import { Processes, type RunOptions } from "../src/Processes.ts";
import { layerPublisher } from "../src/Publisher.ts";
import { reported, session, SessionProgress } from "../src/Session.ts";
import { GitError, PushError } from "../src/Workspace.ts";
import {
  layerAgentMemory,
  layerControlMemory,
  layerHostTest,
  layerProcessesFake,
  layerRescueMemory,
  layerStarted,
  layerWorkspaceMemory,
  settle,
  TestAgent,
  TestControl,
  TestWorkspace,
} from "./support.ts";

type Env = TestAgent | TestControl | TestWorkspace;

const scenario = <A, E>(
  body: (fiber: Fiber.Fiber<void, unknown>) => Effect.Effect<A, E, Env>,
  options: {
    readonly request?: Partial<StartRequest>;
    readonly before?: Effect.Effect<void, never, Env>;
    readonly isolation?: Isolation["Service"]["check"];
    readonly processes?: Layer.Layer<Processes>;
  } = {},
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      if (options.before) yield* options.before;
      const fiber = yield* Effect.forkChild(reported(session));
      yield* settle;
      return yield* body(fiber);
    }).pipe(
      Effect.provide(
        layerCheckpointer.pipe(
          Layer.provideMerge(layerPublisher),
          Layer.provideMerge(
            Layer.mergeAll(
              layerControlMemory,
              layerRescueMemory,
              layerWorkspaceMemory,
              layerAgentMemory,
              options.processes ?? layerProcessesFake,
              layerHostTest("/tmp/sortie-session-test"),
              Layer.succeed(Isolation, { check: options.isolation ?? Effect.void }),
              Layer.succeed(SessionProgress, { set: () => Effect.void }),
            ),
          ),
          Layer.provideMerge(layerStarted(options.request)),
          Layer.provideMerge(TestClock.layer()),
        ),
      ),
    ),
  );

const ended = (text: string, more: object = {}): AgentEvent => ({
  _tag: "TurnEnded",
  text,
  isError: false,
  costUsd: 0.5,
  numTurns: 2,
  ...more,
});
const interrupted = ended("interrupted", { isError: true });
const limit: AgentEvent = { _tag: "RateLimit", status: "rejected", limitType: "five_hour", resetsAt: 60_000, usingOverage: false };

const emit = (...events: ReadonlyArray<AgentEvent>) =>
  TestAgent.pipe(Effect.flatMap((agent) => agent.emit(...events)), Effect.andThen(settle));
const command = (text: string | undefined) =>
  TestControl.pipe(
    Effect.flatMap((control) => control.command(text === undefined ? { _tag: "Stop" } : { _tag: "Prompt", text })),
    Effect.andThen(settle),
  );
const last = TestControl.pipe(Effect.flatMap(({ sent }) => sent), Effect.map((sent) => sent.at(-1)));
const completions = TestControl.pipe(
  Effect.flatMap(({ sent }) => sent),
  Effect.map((sent) => sent.filter((event) => event._tag === "TurnCompleted")),
);

describe("work target and live observations", () => {
  const models = { requested: "opus", reported: "claude-opus-4-1", executed: ["claude-opus-4-1-20250805"] };

  test("a push the work target refuses (moved head) is the turn's error, and the work is rescued, not forced", () =>
    scenario(() =>
      Effect.gen(function* () {
        const workspace = yield* TestWorkspace;
        yield* workspace.failPushes(new PushError({ reason: "non_fast_forward", message: "! [rejected] (stale info)" }));
        yield* workspace.edit;
        yield* emit(ended("Added"));
        const [completed] = yield* completions;
        expect(completed).toMatchObject({ _tag: "TurnCompleted", isError: true, code: "work_target_moved" });
        const tags = yield* (yield* TestControl).tags;
        expect(tags).toContain("RescueUploaded");
      })));

  test("a push the write lease refuses is the turn's error work_target_busy", () =>
    scenario(() =>
      Effect.gen(function* () {
        const workspace = yield* TestWorkspace;
        yield* workspace.failPushes(new PushError({ reason: "rejected", message: "agent git proxy: the branch's write lease is held by another session" }));
        yield* workspace.edit;
        yield* emit(ended("Added"));
        expect((yield* completions)[0]).toMatchObject({ isError: true, code: "work_target_busy" });
      })));

  test("models observed during a turn are sent at once, only to a control plane that accepts them", async () => {
    await scenario(() =>
      Effect.gen(function* () {
        yield* emit({ _tag: "ModelsObserved", models });
        expect(yield* last).toEqual({ _tag: "ModelObserved", models });
      }), { request: { accepts: ["ModelObserved"] } });
    await scenario(() =>
      Effect.gen(function* () {
        yield* emit({ _tag: "ModelsObserved", models }, ended("Done", { models }));
        const tags = yield* (yield* TestControl).tags;
        expect(tags).not.toContain("ModelObserved");
        expect((yield* completions)[0]).toMatchObject({ models });
      }));
  });
});

describe("runSession", () => {
  test("isolation failure is reported before workspace preparation or agent startup", () =>
    scenario(
      () => Effect.gen(function* () {
        expect(yield* (yield* TestAgent).started).toEqual([]);
        expect(yield* (yield* TestControl).sent).toContainEqual({
          _tag: "Failed", code: "sandbox_isolation_unavailable", message: "bubblewrap unavailable",
        });
      }),
      {
        before: Effect.gen(function* () {
          yield* (yield* TestWorkspace).setPrepare(Effect.die("workspace must not be prepared"));
        }),
        isolation: Effect.fail(new IsolationUnavailable({ message: "bubblewrap unavailable" })),
      },
    ));

  test("setup, turn, push before completion, follow-up, stop while idle", () =>
    scenario(
      (fiber) =>
        Effect.gen(function* () {
          const agent = yield* TestAgent;
          expect((yield* agent.started)[0]).toMatchObject({ cwd: "/tmp", repoNotes: "repo notes" });
          expect(yield* agent.prompts).toEqual(["# ENG-1 Add a button"]);
          yield* (yield* TestWorkspace).edit;
          yield* emit({ _tag: "Thought", text: "hm", ephemeral: true }, ended("Added", { structured: { status: "done" } }));
          yield* command("Also test");
          expect((yield* agent.prompts)[1]).toBe("Also test");
          yield* emit(ended("Tested"));
          yield* command(undefined);
          yield* Fiber.join(fiber);
          const { sent, tags } = yield* TestControl;
          expect(yield* tags).toEqual([
            "Hello",
            "Action",
            "Action",
            "Action",
            "Thought",
            "Pushing",
            "Pushed",
            "Usage",
            "TurnCompleted",
            "NothingToPush",
            "Usage",
            "TurnCompleted",
            "NothingToPush",
            "Usage",
            "TurnCompleted",
          ]);
          expect((yield* sent)[8]).toEqual({
            _tag: "TurnCompleted",
            text: "Added",
            isError: false,
            costUsd: 0.5,
            numTurns: 2,
            structured: { status: "done" },
            // The runner's own reading of the checkout, at start and at the end of the turn.
            inspected: { startHead: "sha0", head: "sha1" },
          });
          expect(yield* last).toMatchObject({ text: "Stopped.", isError: false });
          expect(yield* (yield* TestWorkspace).commits).toEqual(["ENG-1 Add a button\n\nAdded"]);
        }),
      { request: { setupCommands: ["echo hi"] } },
    ));

  test("setup commands get only the allowlisted environment, never the runner's", () => {
    const runs: Array<RunOptions> = [];
    return scenario(
      () =>
        Effect.gen(function* () {
          expect(runs).toHaveLength(1);
          expect(runs[0]).toMatchObject({ cwd: "/tmp", extendEnv: false, env: { HOME: "/tmp/sortie-session-test" } });
          expect(Object.keys(runs[0]?.env ?? {}).sort()).toEqual(["HOME", "PATH"]);
          yield* command(undefined);
        }),
      {
        request: { setupCommands: ["bun install --frozen-lockfile"] },
        processes: Layer.succeed(Processes, {
          run: (_command, args, options) => {
            runs.push(options);
            return Effect.succeed({ exitCode: 0, stdout: args.join(" "), stderr: "" });
          },
        }),
      },
    );
  });

  test("prompts that arrive mid-turn wait for their own turn", () =>
    scenario(() =>
      Effect.gen(function* () {
        const agent = yield* TestAgent;
        yield* command("second");
        yield* command("third");
        expect(yield* agent.prompts).toHaveLength(1);
        yield* emit(ended("one"));
        expect((yield* agent.prompts).slice(1)).toEqual(["second"]);
        yield* emit(ended("two"));
        yield* emit(ended("three"));
        expect((yield* completions).map(({ text }) => text)).toEqual(["one", "two", "three"]);
      }),
    ));

  test("a continued session gets the digest of its previous turns", () =>
    scenario(
      () =>
        Effect.gen(function* () {
          const [prompt] = yield* (yield* TestAgent).prompts;
          expect(prompt).toContain("did A");
          expect(prompt).toContain("abc one");
          expect(prompt?.endsWith("# ENG-1 Add a button")).toBe(true);
        }),
      { request: { previousTurns: [{ prompt: "do A", finalText: "did A", headSha: "s", at: 0 }] } },
    ));

  test("stop mid-turn interrupts, pushes and completes the turn once", () =>
    scenario((fiber) =>
      Effect.gen(function* () {
        const agent = yield* TestAgent;
        yield* agent.onInterrupt(interrupted);
        yield* (yield* TestWorkspace).edit;
        yield* command(undefined);
        yield* Fiber.join(fiber);
        expect(yield* completions).toHaveLength(1);
        expect(yield* last).toMatchObject({ text: "Stopped.", isError: false });
        expect(yield* (yield* TestControl).tags).toContain("Pushed");
      }),
    ));

  test("stop of an agent that never answers ends after the grace", () =>
    scenario((fiber) =>
      Effect.gen(function* () {
        yield* command(undefined);
        yield* TestClock.adjust("29 seconds");
        expect(yield* completions).toHaveLength(0);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(fiber);
        expect(yield* last).toMatchObject({ text: "Stopped.", isError: false });
      }),
    ));

  test("stop during preparation ends the session without an agent", () =>
    scenario(
      (fiber) =>
        Effect.gen(function* () {
          yield* command(undefined);
          yield* Fiber.join(fiber);
          expect(yield* (yield* TestAgent).started).toHaveLength(0);
          expect(yield* (yield* TestControl).tags).toEqual(["Hello", "NothingToPush", "TurnCompleted"]);
        }),
      { before: TestWorkspace.pipe(Effect.flatMap((workspace) => workspace.setPrepare(Effect.never))) },
    ));

  const limited = (limits: object) => ({
    request: { agent: { ...makeStartRequest().agent, bundle: makeAgentBundle({ limits }) } },
  });

  test("a turn over its time is interrupted; the session goes on", () =>
    scenario(
      () =>
        Effect.gen(function* () {
          yield* (yield* TestAgent).onInterrupt(interrupted);
          yield* TestClock.adjust("60 seconds");
          yield* settle;
          expect(yield* last).toMatchObject({ _tag: "TurnCompleted", isError: true, code: "turn_timeout" });
          yield* command("next");
          yield* emit(ended("fine"));
          expect(yield* last).toMatchObject({ text: "fine", isError: false });
        }),
      limited({ maxTurnSeconds: 60 }),
    ));

  test("a hung turn is reported and fails the session", () =>
    scenario(
      (fiber) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("60 seconds");
          yield* TestClock.adjust("30 seconds");
          expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
          expect(yield* completions).toMatchObject([{ isError: true, code: "turn_timeout" }]);
          expect(yield* last).toMatchObject({ _tag: "Failed", code: "turn_timeout" });
        }),
      limited({ maxTurnSeconds: 60 }),
    ));

  test("the session's own turn count stops the agent", () =>
    scenario(
      () =>
        Effect.gen(function* () {
          const agent = yield* TestAgent;
          yield* agent.onInterrupt({ ...interrupted, numTurns: 4 } as AgentEvent);
          yield* emit({ _tag: "Usage", costUsd: 0, numTurns: 3 });
          expect(yield* agent.interrupts).toBe(0);
          yield* emit({ _tag: "Usage", costUsd: 0, numTurns: 4 });
          expect(yield* last).toMatchObject({ _tag: "TurnCompleted", code: "budget_exhausted" });
          yield* command("more");
          expect(yield* agent.prompts).toHaveLength(1);
          expect(yield* last).toMatchObject({ _tag: "TurnCompleted", isError: true, code: "budget_exhausted" });
        }),
      limited({ maxTurns: 3 }),
    ));

  test("a rate limit interrupts, refuses prompts until the reset, then resumes", () =>
    scenario(() =>
      Effect.gen(function* () {
        const agent = yield* TestAgent;
        yield* agent.onInterrupt(interrupted);
        yield* emit(limit);
        expect(yield* (yield* TestControl).tags).toContain("RateLimited");
        expect(yield* last).toMatchObject({ code: "rate_limited", isError: true });
        yield* command("again");
        expect(yield* agent.prompts).toHaveLength(1);
        expect(yield* completions).toHaveLength(2);
        yield* TestClock.adjust("60 seconds");
        yield* command("later");
        expect(yield* agent.prompts).toHaveLength(2);
      }),
    ));

  test("a warning does not interrupt", () =>
    scenario(() =>
      Effect.gen(function* () {
        yield* emit({ _tag: "RateLimit", status: "allowed_warning", usingOverage: false });
        expect(yield* (yield* TestAgent).interrupts).toBe(0);
        expect(yield* last).toMatchObject({ _tag: "RateLimited", status: "allowed_warning" });
      }),
    ));

  test("a wrong credential fails the session with its code", () =>
    scenario((fiber) =>
      Effect.gen(function* () {
        yield* (yield* TestAgent).fail(new AgentAuthMismatch({ message: "api key" }));
        expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
        expect(yield* last).toEqual({ _tag: "Failed", message: "api key", code: "claude_auth_mismatch" });
      }),
    ));

  test.each([
    ["crash", new AgentFailure({ message: "boom" })],
    ["exit", undefined],
  ])("an agent %s publishes what there is first", (_name, error) =>
    scenario((fiber) =>
      Effect.gen(function* () {
        const agent = yield* TestAgent;
        yield* (yield* TestWorkspace).edit;
        yield* error ? agent.fail(error) : agent.exit;
        yield* Fiber.await(fiber);
        expect((yield* (yield* TestControl).tags).slice(-3)).toEqual(["Pushing", "Pushed", "Failed"]);
        expect(yield* last).toMatchObject({ code: "runner_failed" });
      }),
    ),
  );

  test("a bug in the conversation publishes what there is first", () =>
    scenario((fiber) =>
      Effect.gen(function* () {
        const agent = yield* TestAgent;
        yield* agent.dieOn("crash");
        yield* emit(ended("one"));
        yield* (yield* TestWorkspace).edit;
        yield* command("crash");
        yield* Fiber.await(fiber);
        expect((yield* (yield* TestControl).tags).slice(-3)).toEqual(["Pushing", "Pushed", "Failed"]);
        expect(yield* last).toMatchObject({ code: "internal" });
      }),
    ));

  test("a workspace that cannot be prepared fails the session", () =>
    scenario(
      (fiber) =>
        Effect.gen(function* () {
          yield* Fiber.await(fiber);
          expect(yield* last).toEqual({ _tag: "Failed", message: "clone failed", code: "runner_failed" });
        }),
      {
        before: TestWorkspace.pipe(
          Effect.flatMap((workspace) =>
            workspace.setPrepare(Effect.fail(new GitError({ operation: "clone", message: "clone failed" }))),
          ),
        ),
      },
    ));

  test("a checkpoint runs during the turn", () =>
    scenario(
      () =>
        Effect.gen(function* () {
          yield* (yield* TestWorkspace).edit;
          yield* TestClock.adjust("60 seconds");
          yield* settle;
          expect(yield* (yield* TestControl).tags).toContain("Checkpoint");
        }),
      { request: { checkpointSeconds: 60 } },
    ));
});
