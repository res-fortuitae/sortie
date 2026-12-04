import type { StartRequest } from "@sortie/core";
import { makeAgentBundle, makeStartRequest } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { Checkpointer, layerCheckpointer } from "../src/Checkpointer.ts";
import { layerPublisher, Publisher, PUSH_RETRIES } from "../src/Publisher.ts";
import { GitError, PushError } from "../src/Workspace.ts";
import {
  layerControlMemory,
  layerRescueMemory,
  layerStarted,
  layerWorkspaceMemory,
  settle,
  TestControl,
  TestRescue,
  TestWorkspace,
} from "./support.ts";

type Env = Publisher | Checkpointer | TestControl | TestRescue | TestWorkspace;
const run = <A, E>(effect: Effect.Effect<A, E, Env>, overrides: Partial<StartRequest> = {}) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        layerCheckpointer.pipe(
          Layer.provideMerge(layerPublisher),
          Layer.provideMerge(Layer.mergeAll(layerControlMemory, layerRescueMemory, layerWorkspaceMemory)),
          Layer.provideMerge(layerStarted(overrides)),
          Layer.provideMerge(TestClock.layer()),
        ),
      ),
    ),
  );

const down = new PushError({ reason: "unavailable", message: "HTTP 503" });
const rejected = new PushError({ reason: "rejected", message: "[remote rejected]" });

const publishEdit = Effect.gen(function* () {
  const workspace = yield* TestWorkspace;
  yield* workspace.edit;
  yield* (yield* Publisher).publish("msg");
});

describe("Publisher", () => {
  test("pushes once, then has nothing to push", () =>
    run(
      Effect.gen(function* () {
        yield* publishEdit;
        yield* (yield* Publisher).publish("again");
        expect(yield* (yield* TestControl).sent).toEqual([
          { _tag: "Pushing", branch: "agent/eng-1", attempt: 1 },
          { _tag: "Pushed", branch: "agent/eng-1", headSha: "sha1", commits: 1, dirty: false },
          { _tag: "NothingToPush", clean: true },
        ]);
      }),
    ));

  test("retries transient failures with backoff", () =>
    run(
      Effect.gen(function* () {
        yield* (yield* TestWorkspace).failPushes(down, down);
        const fiber = yield* Effect.forkChild(publishEdit);
        yield* settle;
        const control = yield* TestControl;
        expect(yield* control.tags).toEqual(["Pushing", "PushFailed"]);
        yield* TestClock.adjust("2 seconds");
        yield* TestClock.adjust("4 seconds");
        yield* Fiber.join(fiber);
        expect(yield* control.tags).toEqual(["Pushing", "PushFailed", "Pushing", "PushFailed", "Pushing", "Pushed"]);
        expect((yield* control.sent)[1]).toMatchObject({ reason: "unavailable", attempt: 1, final: false });
      }),
    ));

  test("gives up after the retries and rescues", () =>
    run(
      Effect.gen(function* () {
        yield* (yield* TestWorkspace).failPushes(down, down, down, down, down);
        const fiber = yield* Effect.forkChild(publishEdit);
        yield* settle;
        for (const seconds of [2, 4, 8]) yield* TestClock.adjust(`${seconds} seconds`);
        yield* Fiber.join(fiber);
        expect(yield* (yield* TestWorkspace).pushes).toBe(PUSH_RETRIES + 1);
        expect((yield* (yield* TestControl).sent).slice(-2)).toMatchObject([
          { _tag: "PushFailed", attempt: 4, final: true },
          { _tag: "RescueUploaded", kind: "git-bundle", headSha: "sha1", bytes: 3 },
        ]);
      }),
    ));

  test("a refusal is never retried", () =>
    run(
      Effect.gen(function* () {
        yield* (yield* TestWorkspace).failPushes(rejected);
        yield* publishEdit;
        expect(yield* (yield* TestWorkspace).pushes).toBe(1);
        expect(yield* (yield* TestControl).tags).toEqual(["Pushing", "PushFailed", "RescueUploaded"]);
      }),
    ));

  test("a failed rescue is reported", () =>
    run(
      Effect.gen(function* () {
        yield* (yield* TestWorkspace).failPushes(rejected);
        yield* (yield* TestRescue).fail;
        yield* publishEdit;
        expect((yield* (yield* TestControl).sent).at(-1)).toEqual({ _tag: "RescueFailed", message: "store down" });
      }),
    ));

  test("work that cannot even be committed is rescued as a patch", () =>
    run(
      Effect.gen(function* () {
        yield* (yield* TestWorkspace).failCommits;
        yield* publishEdit;
        expect(yield* (yield* TestControl).sent).toMatchObject([
          { _tag: "PushFailed", reason: "unknown", final: true },
          { _tag: "RescueUploaded", kind: "patch" },
        ]);
      }),
    ));

  test("work no push would hold is rescued, with and without a push", () =>
    run(
      Effect.gen(function* () {
        yield* (yield* TestWorkspace).strand;
        const control = yield* TestControl;
        yield* (yield* Publisher).publish("msg");
        expect(yield* control.sent).toMatchObject([
          { _tag: "PushFailed", final: true, message: expect.stringContaining("stash") },
          { _tag: "RescueUploaded", kind: "patch" },
        ]);
        yield* publishEdit;
        expect((yield* control.sent).slice(2)).toMatchObject([
          { _tag: "Pushing" },
          { _tag: "Pushed", dirty: true },
          { _tag: "RescueUploaded", kind: "patch" },
        ]);
        // Not a refusal: checkpoints go on.
        yield* (yield* TestWorkspace).edit;
        yield* (yield* Publisher).checkpoint;
        expect((yield* control.tags).at(-1)).toBe("Checkpoint");
      }),
    ));

  test("the push does not wait for a look at what is left", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* TestWorkspace;
        yield* workspace.setScan(Effect.never);
        const fiber = yield* Effect.forkChild(publishEdit);
        yield* settle;
        expect(yield* workspace.pushes).toBe(1);
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(fiber);
        expect((yield* (yield* TestControl).sent).slice(1)).toMatchObject([{ _tag: "Pushed", dirty: true }]);
      }),
    ));

  test("a look that fails only warns: pushed is pushed, and checkpoints go on", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* TestWorkspace;
        const control = yield* TestControl;
        yield* workspace.setScan(Effect.fail(new GitError({ operation: "diff", message: "bad object" })));
        yield* publishEdit;
        yield* (yield* Publisher).publish("again");
        yield* workspace.edit;
        yield* (yield* Publisher).checkpoint;
        expect(yield* control.sent).toMatchObject([
          { _tag: "Pushing" },
          { _tag: "Pushed", dirty: true },
          { _tag: "NothingToPush", clean: false },
          { _tag: "Pushing" },
          { _tag: "Checkpoint" },
        ]);
      }),
    ));

  test("what no rescue could hold is a warning, not a failed rescue", () =>
    run(
      Effect.gen(function* () {
        yield* (yield* TestWorkspace).litter;
        yield* publishEdit;
        yield* (yield* Publisher).publish("again");
        expect(yield* (yield* TestControl).sent).toMatchObject([
          { _tag: "Pushing" },
          { _tag: "Pushed", dirty: true },
          { _tag: "NothingToPush", clean: false },
        ]);
      }),
    ));

  test("a refused push's rescue that misses a part says so", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* TestWorkspace;
        yield* workspace.failPushes(rejected);
        yield* workspace.setScan(
          Effect.succeed({ artifacts: [{ kind: "git-bundle", headSha: "sha1", data: new Uint8Array(3) }], missed: ["other: broken"] }),
        );
        yield* publishEdit;
        expect((yield* (yield* TestControl).sent).slice(-2)).toMatchObject([
          { _tag: "RescueUploaded" },
          { _tag: "RescueFailed", message: "other: broken" },
        ]);
      }),
    ));

  test("an agent without push leaves the repository alone", () =>
    run(
      Effect.gen(function* () {
        yield* publishEdit;
        yield* (yield* Publisher).checkpoint;
        expect(yield* (yield* TestControl).tags).toEqual(["NothingToPush"]);
        expect(yield* (yield* TestWorkspace).commits).toEqual([]);
      }),
      {
        agent: { ...makeStartRequest().agent, bundle: makeAgentBundle({ git: { push: false, openPullRequest: false } }) },
      },
    ));
});

describe("Checkpointer", () => {
  const started = Effect.gen(function* () {
    yield* Effect.forkChild((yield* Checkpointer).run);
    yield* settle;
  });

  test("pushes dirty trees on the timer; the turn still reports Pushed", () =>
    run(
      Effect.gen(function* () {
        yield* started;
        yield* TestClock.adjust("300 seconds");
        const control = yield* TestControl;
        expect(yield* control.tags).toEqual([]);
        yield* (yield* TestWorkspace).edit;
        yield* TestClock.adjust("300 seconds");
        yield* settle;
        expect(yield* control.tags).toEqual(["Pushing", "Checkpoint"]);
        expect(yield* (yield* TestWorkspace).commits).toEqual(["wip: checkpoint"]);
        yield* (yield* Publisher).publish("done");
        expect((yield* control.sent).at(-1)).toMatchObject({ _tag: "Pushed", headSha: "sha1", commits: 1 });
        yield* (yield* Publisher).publish("done");
        expect((yield* control.sent).at(-1)).toEqual({ _tag: "NothingToPush", clean: true });
      }),
      { checkpointSeconds: 300 },
    ));

  test("skips while git is busy; a refused checkpoint is not repeated, the turn rescues", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* TestWorkspace;
        yield* workspace.edit;
        yield* workspace.setBusy(true);
        yield* started;
        yield* TestClock.adjust("60 seconds");
        expect(yield* workspace.pushes).toBe(0);
        yield* workspace.setBusy(false);
        yield* workspace.failPushes(rejected, rejected);
        yield* TestClock.adjust("60 seconds");
        yield* settle;
        yield* TestClock.adjust("600 seconds");
        yield* settle;
        expect(yield* workspace.pushes).toBe(1);
        yield* (yield* Publisher).publish("done");
        expect(yield* (yield* TestControl).tags).toEqual([
          "Pushing",
          "PushFailed",
          "Pushing",
          "PushFailed",
          "RescueUploaded",
        ]);
      }),
      { checkpointSeconds: 60 },
    ));

  test("null disables it", () =>
    run(
      Effect.gen(function* () {
        yield* (yield* TestWorkspace).edit;
        yield* started;
        yield* TestClock.adjust("1 day");
        expect(yield* (yield* TestWorkspace).pushes).toBe(0);
      }),
    ));
});
