import * as Redacted from "effect/Redacted";
import type { ControlCommand, RunnerEvent, StartRequest } from "@sortie/core";
import { makeStartRequest } from "@sortie/testing";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { type AgentEvent, type AgentError, AgentRunner, type AgentStartOptions } from "../src/AgentRunner.ts";
import { Control } from "../src/Control.ts";
import { Host } from "../src/Host.ts";
import { layerProcesses, Processes } from "../src/Processes.ts";
import { RescueError, RescueUploader } from "../src/Rescue.ts";
import { StartedSession } from "../src/StartedSession.ts";
import { GitError, type Leftovers, PushError, type RescueArtifact, Workspace, type WorkspaceState } from "../src/Workspace.ts";

export const layerStarted = (overrides: Partial<StartRequest> = {}) =>
  Layer.succeed(StartedSession, makeStartRequest(overrides));

// --- control ---------------------------------------------------------------

export class TestControl extends Context.Service<
  TestControl,
  {
    readonly sent: Effect.Effect<ReadonlyArray<RunnerEvent>>;
    readonly tags: Effect.Effect<ReadonlyArray<string>>;
    readonly command: (command: ControlCommand) => Effect.Effect<void>;
  }
>()("test/TestControl") {}

export const layerControlMemory = Layer.effectContext(
  Effect.gen(function* () {
    const sent = yield* Ref.make<ReadonlyArray<RunnerEvent>>([]);
    const commands = yield* Queue.unbounded<ControlCommand>();
    return Context.make(Control, {
      send: (event) => Ref.update(sent, (all) => [...all, event]),
      commands: Stream.fromQueue(commands),
      drain: () => Effect.void,
    }).pipe(
      Context.add(TestControl, {
        sent: Ref.get(sent),
        tags: Ref.get(sent).pipe(Effect.map((all) => all.map(({ _tag }) => _tag))),
        command: (command) => Queue.offer(commands, command).pipe(Effect.asVoid),
      }),
    );
  }),
);

// --- workspace -------------------------------------------------------------

export class TestWorkspace extends Context.Service<
  TestWorkspace,
  {
    /** Pretend the agent changed files. */
    readonly edit: Effect.Effect<void>;
    readonly setBusy: (busy: boolean) => Effect.Effect<void>;
    readonly failPushes: (...errors: ReadonlyArray<PushError>) => Effect.Effect<void>;
    /** Work on another branch, say. */
    readonly strand: Effect.Effect<void>;
    /** Changes git can neither commit nor diff: an empty repository, say. */
    readonly litter: Effect.Effect<void>;
    readonly setScan: (scan: Effect.Effect<Leftovers, GitError> | undefined) => Effect.Effect<void>;
    readonly failCommits: Effect.Effect<void>;
    readonly setPrepare: (effect: Effect.Effect<void, GitError>) => Effect.Effect<void>;
    readonly commits: Effect.Effect<ReadonlyArray<string>>;
    readonly pushes: Effect.Effect<number>;
  }
>()("test/TestWorkspace") {}

export const layerWorkspaceMemory = Layer.effectContext(
  Effect.gen(function* () {
    const state = yield* Ref.make<WorkspaceState>({ headSha: "sha0", ahead: 0, dirty: false, busy: false });
    const failures = yield* Ref.make<ReadonlyArray<PushError>>([]);
    const commits = yield* Ref.make<ReadonlyArray<string>>([]);
    const stranded = yield* Ref.make(false);
    const littered = yield* Ref.make(false);
    const scan = yield* Ref.make<Effect.Effect<Leftovers, GitError> | undefined>(undefined);
    const commitFails = yield* Ref.make(false);
    const pushes = yield* Ref.make(0);
    const prepare = yield* Ref.make<Effect.Effect<void, GitError>>(Effect.void);
    return Context.make(Workspace, {
      prepare: Ref.get(prepare).pipe(Effect.flatten),
      verifyAgentSource: Effect.void,
      checkoutBranch: Effect.succeed({ reused: false }),
      notes: Effect.succeed("repo notes"),
      summary: Effect.succeed({ log: "abc one", status: "" }),
      state: Effect.zipWith(Ref.get(state), Ref.get(littered), (s, litter) => ({ ...s, dirty: s.dirty || litter })),
      commitAll: (message) =>
        Effect.gen(function* () {
          if (yield* Ref.get(commitFails)) return yield* new GitError({ operation: "commit", message: "no commit" });
          if (!(yield* Ref.get(state)).dirty) return;
          const count = (yield* Ref.updateAndGet(commits, (all) => [...all, message])).length;
          yield* Ref.update(state, (s) => ({ ...s, dirty: false, ahead: s.ahead + 1, headSha: `sha${count}` }));
        }),
      push: () =>
        Effect.gen(function* () {
          yield* Ref.update(pushes, (n) => n + 1);
          const failure = yield* Ref.modify(failures, ([head, ...rest]) => [head, rest] as const);
          if (failure) return yield* failure;
          yield* Ref.update(state, (s) => ({ ...s, ahead: 0 }));
        }),
      inspected: Ref.get(state).pipe(Effect.map(({ headSha }) => ({ startHead: "sha0", head: headSha }))),
      rescue: Effect.gen(function* () {
        const { ahead, dirty, headSha } = yield* Ref.get(state);
        const left = yield* Ref.get(stranded);
        const set = yield* Ref.get(scan);
        if (set !== undefined) return yield* set;
        return {
          artifacts: [
            ...(ahead > 0 ? [{ kind: "git-bundle" as const, headSha, data: new Uint8Array(3) }] : []),
            ...(dirty || left ? [{ kind: "patch" as const, headSha, data: new Uint8Array(2) }] : []),
          ],
          missed: [],
        };
      }),
    }).pipe(
      Context.add(TestWorkspace, {
        edit: Ref.update(state, (s) => ({ ...s, dirty: true })),
        setBusy: (busy) => Ref.update(state, (s) => ({ ...s, busy })),
        failPushes: (...errors) => Ref.set(failures, errors),
        strand: Ref.set(stranded, true),
        litter: Ref.set(littered, true),
        setScan: (next) => Ref.set(scan, next),
        failCommits: Ref.set(commitFails, true),
        setPrepare: (effect) => Ref.set(prepare, effect),
        commits: Ref.get(commits),
        pushes: Ref.get(pushes),
      }),
    );
  }),
);

// --- rescue ----------------------------------------------------------------

export class TestRescue extends Context.Service<
  TestRescue,
  { readonly fail: Effect.Effect<void>; readonly uploads: Effect.Effect<ReadonlyArray<RescueArtifact>> }
>()("test/TestRescue") {}

export const layerRescueMemory = Layer.effectContext(
  Effect.gen(function* () {
    const uploads = yield* Ref.make<ReadonlyArray<RescueArtifact>>([]);
    const failing = yield* Ref.make(false);
    return Context.make(RescueUploader, {
      upload: (artifact) =>
        Effect.gen(function* () {
          if (yield* Ref.get(failing)) return yield* new RescueError({ message: "store down", retryable: false });
          yield* Ref.update(uploads, (all) => [...all, artifact]);
          const { kind, headSha, data } = artifact;
          return { kind, headSha, key: `rescue/${kind}`, bytes: data.length };
        }),
    }).pipe(Context.add(TestRescue, { fail: Ref.set(failing, true), uploads: Ref.get(uploads) }));
  }),
);

// --- agent -----------------------------------------------------------------

export class TestAgent extends Context.Service<
  TestAgent,
  {
    readonly emit: (...events: ReadonlyArray<AgentEvent>) => Effect.Effect<void>;
    readonly exit: Effect.Effect<void>;
    readonly fail: (error: AgentError) => Effect.Effect<void>;
    /** Defects when told this. */
    readonly dieOn: (prompt: string) => Effect.Effect<void>;
    readonly started: Effect.Effect<ReadonlyArray<AgentStartOptions>>;
    readonly prompts: Effect.Effect<ReadonlyArray<string>>;
    readonly interrupts: Effect.Effect<number>;
    /** What an interrupt makes the agent say. */
    readonly onInterrupt: (...events: ReadonlyArray<AgentEvent>) => Effect.Effect<void>;
  }
>()("test/TestAgent") {}

export const layerAgentMemory = Layer.effectContext(
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<AgentEvent, AgentError | Cause.Done>();
    const started = yield* Ref.make<ReadonlyArray<AgentStartOptions>>([]);
    const prompts = yield* Ref.make<ReadonlyArray<string>>([]);
    const interrupts = yield* Ref.make(0);
    const fatal = yield* Ref.make<string | undefined>(undefined);
    const reaction = yield* Ref.make<ReadonlyArray<AgentEvent>>([]);
    return Context.make(AgentRunner, {
      start: (options) =>
        Ref.update(started, (all) => [...all, options]).pipe(
          Effect.as({
            events: Stream.fromQueue(events),
            prompt: (text: string) =>
              Ref.update(prompts, (all) => [...all, text]).pipe(
                Effect.andThen(Ref.get(fatal)),
                Effect.flatMap((prompt) => (prompt === text ? Effect.die(new Error("bug")) : Effect.void)),
              ),
            interrupt: Ref.update(interrupts, (n) => n + 1).pipe(
              Effect.andThen(Ref.get(reaction)),
              Effect.flatMap((all) => Queue.offerAll(events, all)),
              Effect.asVoid,
            ),
          }),
        ),
    }).pipe(
      Context.add(TestAgent, {
        emit: (...all) => Queue.offerAll(events, all).pipe(Effect.asVoid),
        exit: Queue.end(events).pipe(Effect.asVoid),
        dieOn: (prompt) => Ref.set(fatal, prompt),
        fail: (error) => Queue.fail(events, error).pipe(Effect.asVoid),
        started: Ref.get(started),
        prompts: Ref.get(prompts),
        interrupts: Ref.get(interrupts),
        onInterrupt: (...all) => Ref.set(reaction, all),
      }),
    );
  }),
);

// --- processes, host -------------------------------------------------------

export const layerProcessesFake = Layer.succeed(Processes, {
  run: (_command, args) => Effect.succeed({ exitCode: 0, stdout: args.join(" "), stderr: "" }),
});

export const layerProcessesNode = layerProcesses.pipe(Layer.provideMerge(NodeServices.layer));

export const layerHostTest = (root: string, boatOAuthToken?: string) =>
  Layer.succeed(Host, {
    env: { PATH: process.env["PATH"] ?? "", HOME: root },
    pluginsDir: `${root}/plugins`,
    claudeConfigDir: `${root}/claude`,
    ...(boatOAuthToken === undefined ? {} : { boatOAuthToken: Redacted.make(boatOAuthToken) }),
    claudeExecutable: Option.none(),
    scratchRoot: root,
  });

/** Let every runnable fiber run without moving time. */
export const settle = TestClock.adjust(0).pipe(Effect.andThen(Effect.yieldNow), Effect.repeat({ times: 30 }));
