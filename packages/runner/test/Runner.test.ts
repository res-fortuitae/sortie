import type { RunnerEvent, StartRequest } from "@sortie/core";
import { describe, expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { AgentRunner, type AgentEvent, type AgentStartOptions } from "../src/AgentRunner.ts";
import type { ControlChannel } from "../src/Control.ts";
import { GitError, type GitWorkspace, type PushResult } from "../src/Git.ts";
import {
  handleRequest,
  makeRunnerController,
  runSession,
  turnCommitMessage,
  type SessionDeps,
} from "../src/Runner.ts";
import { shell } from "../src/Process.ts";

const startRequest: StartRequest = {
  sessionKey: "linear_s1",
  controlUrl: "wss://worker.example/vm/linear_s1/ws",
  sessionToken: "tok",
  repo: {
    cloneUrl: "https://worker.example/git/linear_s1/acme/sample.git",
    baseBranch: "main",
    branch: "agent/eng-1",
    workdir: "/tmp",
  },
  git: { authorName: "Agent", authorEmail: "agent@example.com", coAuthors: ["Jane <jane@example.com>"] },
  agent: {
    prompt: "# ENG-1 Add a button",
    systemPromptAppend: "append",
    model: "claude-sonnet",
    llmBaseUrl: "https://worker.example/llm/linear_s1",
    maxBudgetUsd: 5,
    maxTurns: 20,
  },
  setupCommands: ["echo setting-up"],
};

// ---------------------------------------------------------------------------
// Controller (/start handling)
// ---------------------------------------------------------------------------

describe("makeRunnerController", () => {
  test("400 on invalid body, 202 then 409, status transitions", async () => {
    const gate = Effect.runSync(Deferred.make<void>());
    const launched: Array<string> = [];
    const controller = makeRunnerController((request) =>
      Effect.sync(() => launched.push(request.sessionKey)).pipe(Effect.andThen(Deferred.await(gate))),
    );
    expect(controller.status()).toEqual({ state: "idle" });

    const bad = await Effect.runPromise(controller.start({ sessionKey: 1 }));
    expect(bad.status).toBe(400);
    expect(controller.status().state).toBe("idle");

    const ok = await Effect.runPromise(controller.start(startRequest));
    expect(ok).toEqual({ status: 202, body: { accepted: true, sessionKey: "linear_s1" } });
    expect(controller.status()).toMatchObject({ state: "running", sessionKey: "linear_s1", phase: "connecting" });

    const again = await Effect.runPromise(controller.start(startRequest));
    expect(again.status).toBe(409);

    await Bun.sleep(5);
    expect(launched).toEqual(["linear_s1"]);
    Effect.runSync(Deferred.succeed(gate, undefined));
    await Effect.runPromise(controller.awaitSession);
    expect(controller.status()).toMatchObject({ state: "finished", sessionKey: "linear_s1" });
  });

  test("the session fiber outlives the request's scope and an interrupted request fiber", async () => {
    const gate = Effect.runSync(Deferred.make<void>());
    let finished = false;
    const controller = makeRunnerController(() =>
      Deferred.await(gate).pipe(Effect.andThen(Effect.sync(() => (finished = true)))),
    );
    // Simulate the HTTP server: a per-request scope, and the request fiber
    // being interrupted once the response is written.
    const requestFiber = Effect.runFork(
      Effect.scoped(controller.start(startRequest).pipe(Effect.andThen(Effect.never))),
    );
    await Bun.sleep(5);
    await Effect.runPromise(Fiber.interrupt(requestFiber));
    expect(controller.status().state).toBe("running");
    Effect.runSync(Deferred.succeed(gate, undefined));
    await Effect.runPromise(controller.awaitSession);
    expect(finished).toBe(true);
    expect(controller.status().state).toBe("finished");
  });

  test("a failing session is reported as failed", async () => {
    const controller = makeRunnerController(() => Effect.fail(new GitError({ operation: "clone", message: "nope" })));
    await Effect.runPromise(controller.start(startRequest));
    await Effect.runPromise(controller.awaitSession);
    expect(controller.status()).toMatchObject({ state: "failed", error: "nope" });
  });

  test("HTTP routes", async () => {
    const controller = makeRunnerController(() => Effect.never);
    const call = (request: Request) =>
      Effect.runPromise(
        handleRequest(controller).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
          Effect.map((response) => HttpServerResponse.toWeb(response)),
          Effect.scoped,
        ),
      );
    const health = await call(new Request("http://vm/health"));
    expect(await health.text()).toBe("ok");
    const start = await call(
      new Request("http://vm/start", { method: "POST", body: JSON.stringify(startRequest) }),
    );
    expect(start.status).toBe(202);
    const conflict = await call(
      new Request("http://vm/start", { method: "POST", body: JSON.stringify(startRequest) }),
    );
    expect(conflict.status).toBe(409);
    const status = await call(new Request("http://vm/status"));
    expect(await status.json()).toMatchObject({ state: "running", sessionKey: "linear_s1" });
    const invalid = await call(new Request("http://vm/start", { method: "POST", body: "not json" }));
    expect(invalid.status).toBe(400); // the body is validated before the 409 check
    expect((await call(new Request("http://vm/nope"))).status).toBe(404);
    const fresh = makeRunnerController(() => Effect.never);
    const bad = await Effect.runPromise(
      handleRequest(fresh).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request("http://vm/start", { method: "POST", body: "not json" })),
        ),
        Effect.map((response) => HttpServerResponse.toWeb(response)),
        Effect.scoped,
      ),
    );
    expect(bad.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Session flow with fakes
// ---------------------------------------------------------------------------

interface Harness {
  readonly sent: Array<RunnerEvent>;
  readonly calls: Array<string>;
  readonly commands: Queue.Queue<{ readonly _tag: "Prompt"; readonly text: string } | { readonly _tag: "Stop" }>;
  readonly agentEvents: Queue.Queue<AgentEvent, import("effect/Cause").Done>;
  readonly started: Array<AgentStartOptions>;
  readonly deps: SessionDeps;
  readonly agentLayer: Layer.Layer<AgentRunner>;
}

const makeHarness = (options: {
  pushes?: Array<PushResult>;
  prepareFails?: boolean;
  onInterrupt?: (h: Harness) => Effect.Effect<void>;
}): Harness => {
  const sent: Array<RunnerEvent> = [];
  const calls: Array<string> = [];
  const commands = Effect.runSync(Queue.unbounded<{ _tag: "Prompt"; text: string } | { _tag: "Stop" }>());
  const agentEvents = Effect.runSync(Queue.unbounded<AgentEvent, import("effect/Cause").Done>());
  const started: Array<AgentStartOptions> = [];
  const pushes = [...(options.pushes ?? [])];
  const control: ControlChannel = {
    send: (event) => Effect.sync(() => void sent.push(event)),
    commands: Stream.fromQueue(commands),
    isConnected: Effect.succeed(true),
    drain: () => Effect.void,
  };
  const git = (): GitWorkspace => ({
    config: undefined as never,
    git: () => Effect.die("unused"),
    prepare: options.prepareFails
      ? Effect.fail(new GitError({ operation: "clone", message: "clone failed" }))
      : Effect.sync(() => void calls.push("prepare")),
    checkoutBranch: Effect.sync(() => {
      calls.push("checkout");
      return { reused: false } as const;
    }),
    commitAndPush: (message, coAuthors) =>
      Effect.sync(() => {
        calls.push(`push:${message.split("\n")[0]}:${coAuthors.join(",")}`);
        return pushes.shift() ?? { pushed: false };
      }),
    headSha: Effect.succeed("sha"),
  });
  const harness: Harness = {
    sent,
    calls,
    commands,
    agentEvents,
    started,
    deps: { control: () => Effect.succeed(control), git, shell, stopGracePeriod: "2 seconds" },
    agentLayer: Layer.succeed(AgentRunner, {
      start: (startOptions) =>
        Effect.sync(() => {
          started.push(startOptions);
          return {
            events: Stream.fromQueue(agentEvents),
            prompt: (text: string) => Effect.sync(() => void calls.push(`prompt:${text}`)),
            interrupt: Effect.suspend(() => {
              calls.push("interrupt");
              return options.onInterrupt ? options.onInterrupt(harness) : Effect.void;
            }),
            close: Effect.sync(() => {
              calls.push("close");
              Queue.endUnsafe(agentEvents);
            }),
          };
        }),
    }),
  };
  return harness;
};

const turn = (text: string, isError = false): AgentEvent => ({
  _tag: "TurnCompleted",
  text,
  isError,
  costUsd: 0.5,
  numTurns: 2,
});

const until = async (predicate: () => boolean, timeoutMs = 3_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timeout");
    await Bun.sleep(5);
  }
};

describe("runSession", () => {
  test("hello → git → setup → agent events → push per turn → follow-up → stop while idle", async () => {
    const h = makeHarness({ pushes: [{ pushed: true, headSha: "abc", commits: 2 }] });
    const fiber = Effect.runFork(runSession(startRequest, h.deps).pipe(Effect.provide(h.agentLayer)));

    await until(() => h.started.length === 1);
    expect(h.started[0]).toMatchObject({
      prompt: "# ENG-1 Add a button",
      cwd: "/tmp",
      apiKey: "tok",
      llmBaseUrl: "https://worker.example/llm/linear_s1",
      model: "claude-sonnet",
      maxTurns: 20,
    });
    Queue.offerUnsafe(h.agentEvents, { _tag: "Thought", text: "thinking", ephemeral: true });
    Queue.offerUnsafe(h.agentEvents, { _tag: "Action", tool: "Bash", parameter: "ls" });
    Queue.offerUnsafe(h.agentEvents, turn("Added the button"));
    await until(() => h.sent.some((e) => e._tag === "TurnCompleted"));

    Queue.offerUnsafe(h.commands, { _tag: "Prompt", text: "Also add a test" });
    await until(() => h.calls.includes("prompt:Also add a test"));
    Queue.offerUnsafe(h.agentEvents, turn("Added the test"));
    await until(() => h.sent.filter((e) => e._tag === "TurnCompleted").length === 2);

    Queue.offerUnsafe(h.commands, { _tag: "Stop" });
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(exit._tag).toBe("Success");

    expect(h.sent.map((e) => e._tag)).toEqual([
      "Hello",
      "Action", // git checkout
      "Action", // setup start
      "Action", // setup result
      "Thought",
      "Action",
      "Pushed",
      "TurnCompleted",
      "NothingToPush",
      "TurnCompleted",
      "NothingToPush",
      "TurnCompleted",
    ]);
    expect(h.sent[1]).toMatchObject({ tool: "git", parameter: "checkout agent/eng-1" });
    expect(h.sent[2]).toEqual({ _tag: "Action", tool: "setup", parameter: "echo setting-up" });
    expect(h.sent[3]).toMatchObject({ tool: "setup", result: "exit 0\nsetting-up" });
    expect(h.sent[6]).toEqual({ _tag: "Pushed", branch: "agent/eng-1", headSha: "abc", commits: 2 });
    expect(h.sent[7]).toEqual({ _tag: "TurnCompleted", text: "Added the button", isError: false, costUsd: 0.5, numTurns: 2 });
    expect(h.sent[11]).toMatchObject({ _tag: "TurnCompleted", text: "Stopped." });
    expect(h.calls).toEqual([
      "prepare",
      "checkout",
      "push:ENG-1 Add a button:Jane <jane@example.com>",
      "prompt:Also add a test",
      "push:Also add a test:Jane <jane@example.com>",
      "close",
      "push:Also add a test:Jane <jane@example.com>",
    ]);
  });

  test("stop during a turn interrupts, pushes, then completes the turn", async () => {
    const h = makeHarness({
      pushes: [{ pushed: true, headSha: "def", commits: 1 }],
      onInterrupt: (harness) => Effect.sync(() => Queue.offerUnsafe(harness.agentEvents, turn("Interrupted", true))),
    });
    const fiber = Effect.runFork(runSession(startRequest, h.deps).pipe(Effect.provide(h.agentLayer)));
    await until(() => h.started.length === 1);
    Queue.offerUnsafe(h.commands, { _tag: "Stop" });
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(exit._tag).toBe("Success");
    expect(h.calls).toContain("interrupt");
    expect(h.sent.slice(-2)).toEqual([
      { _tag: "Pushed", branch: "agent/eng-1", headSha: "def", commits: 1 },
      { _tag: "TurnCompleted", text: "Stopped.", isError: false, costUsd: 0.5, numTurns: 2 },
    ]);
    expect(h.sent.filter((e) => e._tag === "TurnCompleted")).toHaveLength(1);
  });

  test("stop during a turn that never reports back still finishes after the grace period", async () => {
    const h = makeHarness({});
    const fiber = Effect.runFork(runSession(startRequest, h.deps).pipe(Effect.provide(h.agentLayer)));
    await until(() => h.started.length === 1);
    Queue.offerUnsafe(h.commands, { _tag: "Stop" });
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(exit._tag).toBe("Success");
    expect(h.sent.slice(-2)).toEqual([
      { _tag: "NothingToPush" },
      { _tag: "TurnCompleted", text: "Stopped.", isError: false, costUsd: 0, numTurns: 0 },
    ]);
  }, 10_000);

  test("fatal errors are reported as Failed", async () => {
    const h = makeHarness({ prepareFails: true });
    const exit = await Effect.runPromise(
      Effect.exit(runSession(startRequest, h.deps).pipe(Effect.provide(h.agentLayer))),
    );
    expect(exit._tag).toBe("Failure");
    expect(h.sent).toEqual([
      { _tag: "Hello", runnerVersion: expect.any(String) },
      { _tag: "Failed", message: "clone failed" },
    ]);
  });

  test("agent exiting unexpectedly pushes what it has and fails", async () => {
    const h = makeHarness({ pushes: [{ pushed: true, headSha: "x", commits: 1 }] });
    const fiber = Effect.runFork(runSession(startRequest, h.deps).pipe(Effect.provide(h.agentLayer)));
    await until(() => h.started.length === 1);
    Queue.endUnsafe(h.agentEvents);
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(exit._tag).toBe("Failure");
    expect(h.sent.slice(-2)).toEqual([
      { _tag: "Pushed", branch: "agent/eng-1", headSha: "x", commits: 1 },
      { _tag: "Failed", message: "The agent process exited unexpectedly." },
    ]);
  });

  test("turnCommitMessage", () => {
    expect(turnCommitMessage("# Title\nbody", "Summary")).toBe("Title\n\nSummary");
    expect(turnCommitMessage("", "")).toBe("Agent changes");
  });
});
