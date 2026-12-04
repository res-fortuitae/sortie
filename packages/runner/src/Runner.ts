/**
 * The in-sandbox runner program, served by `main.ts` (the process entry in
 * the Boat sandbox).
 *
 * HTTP (on :8080, reached through Boat's token-gated hosted port):
 * - `GET /health`  → `ok`
 * - `POST /start`  → decode `StartRequest`, 202 and run the session in the
 *   background; 409 if a session was already started; 400 on a bad body.
 * - `GET /status`  → `RunnerStatus` JSON.
 *
 * The session runs on a DETACHED fiber (`Effect.forkDetach`: no parent, so
 * the HTTP server interrupting/finishing the request fiber does not touch
 * it) and provides its own scope (`Effect.scoped`), so nothing it acquires is
 * tied to the request's scope.
 */
import type { StartRequest as StartRequestType, RunnerEvent } from "@sortie/core";
import { StartRequest } from "@sortie/core";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { AgentRunner, type AgentEvent, type AgentSessionHandle } from "./AgentRunner.ts";
import { layerClaude, truncate } from "./ClaudeRunner.ts";
import { connectControl, type ControlChannel, type ControlOptions } from "./Control.ts";
import { commitSubject, makeGitWorkspace, type GitConfig, type GitWorkspace } from "./Git.ts";
import { shell, type ProcessError, type ProcessResult, type RunOptions } from "./Process.ts";

export const RUNNER_VERSION = "0.1.0";

export type RunnerPhase = "connecting" | "preparing" | "setup" | "agent" | "stopping";

export type RunnerStatus =
  | { readonly state: "idle" }
  | {
      readonly state: "running";
      readonly sessionKey: string;
      readonly startedAt: string;
      readonly phase: RunnerPhase;
    }
  | {
      readonly state: "finished";
      readonly sessionKey: string;
      readonly startedAt: string;
      readonly finishedAt: string;
    }
  | {
      readonly state: "failed";
      readonly sessionKey: string;
      readonly startedAt: string;
      readonly finishedAt: string;
      readonly error: string;
    };

export class SessionError extends Data.TaggedError("SessionError")<{ readonly message: string }> {}

/** Everything the session flow touches outside the agent (swappable in tests). */
export interface SessionDeps {
  readonly control: (options: ControlOptions) => Effect.Effect<ControlChannel, never, Scope.Scope>;
  readonly git: (config: GitConfig) => GitWorkspace;
  readonly shell: (commandLine: string, options: RunOptions) => Effect.Effect<ProcessResult, ProcessError>;
  /** How long a Stop waits for the interrupted turn to finish. @default 30 seconds */
  readonly stopGracePeriod?: Duration.Input;
  /** Per setup command timeout. @default 20 minutes */
  readonly setupTimeout?: Duration.Input;
}

export const defaultSessionDeps: SessionDeps = {
  control: connectControl,
  git: makeGitWorkspace,
  shell,
};

// ---------------------------------------------------------------------------
// /start handling (unit-tested)
// ---------------------------------------------------------------------------

export interface HttpResult {
  readonly status: number;
  readonly body: unknown;
}

export interface RunnerController {
  readonly status: () => RunnerStatus;
  /** Validate + accept a start request; launches the session detached. */
  readonly start: (body: unknown) => Effect.Effect<HttpResult>;
  /** Resolves when the detached session fiber finished (tests). */
  readonly awaitSession: Effect.Effect<void>;
}

const decodeStartRequest = Schema.decodeUnknownEffect(StartRequest);

export const makeRunnerController = (
  launch: (
    request: StartRequestType,
    setPhase: (phase: RunnerPhase) => void,
  ) => Effect.Effect<void, unknown>,
): RunnerController => {
  let status: RunnerStatus = { state: "idle" };
  let done: Promise<void> = Promise.resolve();

  const start = (body: unknown): Effect.Effect<HttpResult> =>
    Effect.gen(function* () {
      const decoded = yield* decodeStartRequest(body).pipe(Effect.result);
      if (decoded._tag === "Failure") {
        return { status: 400, body: { error: "invalid StartRequest", details: String(decoded.failure) } };
      }
      const request = decoded.success;
      // Check-and-set without yielding in between: no two sessions per VM.
      if (status.state !== "idle") {
        return {
          status: 409,
          body: { error: "a session was already started on this runner", status },
        };
      }
      const startedAt = new Date().toISOString();
      const sessionKey = request.sessionKey;
      status = { state: "running", sessionKey, startedAt, phase: "connecting" };
      const setPhase = (phase: RunnerPhase) => {
        if (status.state === "running") status = { ...status, phase };
      };
      let resolveDone!: () => void;
      done = new Promise((resolve) => (resolveDone = resolve));
      yield* launch(request, setPhase).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            const finishedAt = new Date().toISOString();
            status = Exit.isSuccess(exit)
              ? { state: "finished", sessionKey, startedAt, finishedAt }
              : {
                  state: "failed",
                  sessionKey,
                  startedAt,
                  finishedAt,
                  error: errorMessage(exit.cause),
                };
            resolveDone();
          }),
        ),
        Effect.ignore,
        // No parent fiber, no scope: outlives the request that started it.
        Effect.forkDetach,
      );
      return { status: 202, body: { accepted: true, sessionKey } };
    });

  return {
    status: () => status,
    start,
    awaitSession: Effect.promise(() => done),
  };
};

const errorMessage = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause);
  if (error instanceof Error || (typeof error === "object" && error !== null && "message" in error)) {
    const message = (error as { message: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return Cause.pretty(cause);
};

// ---------------------------------------------------------------------------
// Session flow
// ---------------------------------------------------------------------------

const action = (tool: string, parameter: string, result?: string): RunnerEvent =>
  result === undefined ? { _tag: "Action", tool, parameter } : { _tag: "Action", tool, parameter, result };

const toRunnerEvent = (event: AgentEvent): RunnerEvent => {
  switch (event._tag) {
    case "Thought":
      return { _tag: "Thought", text: event.text, ephemeral: event.ephemeral };
    case "Action":
      return action(event.tool, event.parameter, event.result);
    case "TurnCompleted":
      return {
        _tag: "TurnCompleted",
        text: event.text,
        isError: event.isError,
        costUsd: event.costUsd,
        numTurns: event.numTurns,
      };
    case "Failed":
      return { _tag: "Failed", message: event.message };
  }
};

const tail = (text: string, max: number) => (text.length <= max ? text : `…${text.slice(text.length - max + 1)}`);

/** Commit message for a turn: subject from the prompt, body from the agent's summary. */
export const turnCommitMessage = (prompt: string, summary: string): string => {
  const subject = commitSubject(prompt);
  const body = truncate(summary.trim(), 2000);
  return body.length > 0 ? `${subject}\n\n${body}` : subject;
};

/**
 * Run one session end to end. Fails with `SessionError` after reporting
 * `Failed` on the control channel.
 */
export const runSession = (
  request: StartRequestType,
  deps: SessionDeps = defaultSessionDeps,
  setPhase: (phase: RunnerPhase) => void = () => {},
): Effect.Effect<void, SessionError, AgentRunner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const control = yield* deps.control({
        url: request.controlUrl,
        token: Redacted.value(request.sessionToken),
        ...(request.control ? { heartbeatInterval: `${request.control.heartbeatSeconds} seconds` as const } : {}),
      });
      const send = control.send;
      yield* send({ _tag: "Hello", runnerVersion: RUNNER_VERSION });

      const git = deps.git({
        workdir: request.repo.workdir,
        cloneUrl: request.repo.cloneUrl,
        baseBranch: request.repo.baseBranch,
        branch: request.repo.branch,
        authorName: request.git.authorName,
        authorEmail: request.git.authorEmail,
        sessionToken: Redacted.value(request.sessionToken),
      });

      const flow = Effect.gen(function* () {
        setPhase("preparing");
        yield* git.prepare;
        const { reused } = yield* git.checkoutBranch;
        yield* send(
          action(
            "git",
            `checkout ${request.repo.branch}`,
            reused ? "Continuing the existing branch" : `New branch from ${request.repo.baseBranch}`,
          ),
        );

        setPhase("setup");
        for (const command of request.setupCommands) {
          yield* send(action("setup", command));
          const result = yield* deps
            .shell(command, { cwd: request.repo.workdir })
            .pipe(Effect.timeout(deps.setupTimeout ?? "20 minutes"));
          // A failing setup command is reported, not fatal: the agent may fix it.
          yield* send(action("setup", command, tail(`exit ${result.exitCode}\n${result.stdout}`.trim(), 2000)));
        }

        setPhase("agent");
        const agent = yield* AgentRunner;
        const handle = yield* agent.start({
          prompt: request.agent.prompt,
          cwd: request.repo.workdir,
          model: request.agent.model,
          systemPromptAppend: request.agent.systemPromptAppend,
          auth: request.agent.auth,
          maxBudgetUsd: request.agent.maxBudgetUsd,
          maxTurns: request.agent.maxTurns,
        });
        yield* driveAgent(request, handle, git, control, deps, setPhase);
      });

      yield* flow.pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const message = errorMessage(cause);
            yield* send({ _tag: "Failed", message });
            yield* control.drain("10 seconds");
            return yield* Effect.fail(new SessionError({ message }));
          }),
        ),
      );
      yield* control.drain("10 seconds");
    }),
  );

const driveAgent = (
  request: StartRequestType,
  handle: AgentSessionHandle,
  git: GitWorkspace,
  control: ControlChannel,
  deps: SessionDeps,
  setPhase: (phase: RunnerPhase) => void,
) =>
  Effect.gen(function* () {
    const send = control.send;
    let pendingTurns = 1;
    let stopping = false;
    let finalizedAfterStop = false;
    let currentPrompt = request.agent.prompt;
    let lastCost = 0;
    let lastNumTurns = 0;

    const pushWork = (summary: string) =>
      git.commitAndPush(turnCommitMessage(currentPrompt, summary), request.git.coAuthors).pipe(
        Effect.flatMap((result) =>
          send(
            result.pushed
              ? {
                  _tag: "Pushed",
                  branch: request.repo.branch,
                  headSha: result.headSha,
                  commits: result.commits,
                  dirty: false,
                }
              : { _tag: "NothingToPush" },
          ),
        ),
        // A failed push is reported but does not end the session.
        Effect.catch((error) => send(action("git", `push ${request.repo.branch}`, `Error: ${error.message}`))),
      );

    const finishTurn = (turn: Extract<AgentEvent, { _tag: "TurnCompleted" }>) =>
      Effect.gen(function* () {
        yield* pushWork(turn.text);
        yield* send(toRunnerEvent(turn));
      });

    // Control commands → agent.
    yield* control.commands.pipe(
      Stream.runForEach((command) =>
        Effect.gen(function* () {
          if (command._tag === "Prompt") {
            if (stopping) return;
            pendingTurns += 1;
            currentPrompt = command.text;
            yield* handle.prompt(command.text);
            return;
          }
          if (stopping) return;
          stopping = true;
          setPhase("stopping");
          if (pendingTurns > 0) {
            yield* handle.interrupt;
            // If the interrupted turn never reports back, end the session anyway.
            yield* Effect.sleep(deps.stopGracePeriod ?? "30 seconds").pipe(
              Effect.andThen(handle.close),
              Effect.forkScoped,
            );
          } else {
            yield* handle.close;
          }
        }),
      ),
      Effect.forkScoped,
    );

    // Agent events → control.
    const consume = handle.events.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event._tag !== "TurnCompleted") {
            yield* send(toRunnerEvent(event));
            return;
          }
          pendingTurns = Math.max(0, pendingTurns - 1);
          lastCost = event.costUsd;
          lastNumTurns = event.numTurns;
          // The turn a Stop interrupted reports an execution error: it is not one.
          yield* finishTurn(stopping && event.isError ? { ...event, text: "Stopped.", isError: false } : event);
          if (stopping && !finalizedAfterStop) {
            finalizedAfterStop = true;
            yield* handle.close;
          }
        }),
      ),
    );

    yield* consume.pipe(
      Effect.catchCause((cause) =>
        // Save whatever the agent produced before reporting the failure.
        pushWork("").pipe(Effect.andThen(Effect.failCause(cause))),
      ),
    );

    if (stopping && !finalizedAfterStop) {
      finalizedAfterStop = true;
      yield* finishTurn({
        _tag: "TurnCompleted",
        text: "Stopped.",
        isError: false,
        costUsd: lastCost,
        numTurns: lastNumTurns,
      });
    } else if (!stopping) {
      yield* pushWork("");
      return yield* new SessionError({ message: "The agent process exited unexpectedly." });
    }
  });

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

export interface RunnerProgramOptions {
  /** @default layerClaude */
  readonly agent?: Layer.Layer<AgentRunner>;
  readonly deps?: Partial<SessionDeps>;
}

/** Route one HTTP request (exported for tests). */
export const handleRequest = (controller: RunnerController) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest;
    const url = new URL(request.url, "http://sandbox");
    if (request.method === "GET" && url.pathname === "/health") {
      return HttpServerResponse.text("ok");
    }
    if (request.method === "GET" && url.pathname === "/status") {
      return HttpServerResponse.jsonUnsafe(controller.status());
    }
    if (request.method === "POST" && url.pathname === "/start") {
      const body = yield* request.json.pipe(Effect.orElseSucceed(() => undefined));
      const result = yield* controller.start(body);
      return HttpServerResponse.jsonUnsafe(result.body, { status: result.status });
    }
    return HttpServerResponse.text("sortie runner: GET /health, POST /start, GET /status", { status: 404 });
  });

/**
 * The runner program (served by `main.ts`). One runner process serves
 * exactly one session.
 */
export const makeRunnerProgram = (options: RunnerProgramOptions = {}) =>
  Effect.sync(() => {
    const agentLayer = options.agent ?? layerClaude;
    const deps: SessionDeps = { ...defaultSessionDeps, ...options.deps };
    const controller = makeRunnerController((request, setPhase) =>
      runSession(request, deps, setPhase).pipe(
        Effect.provide(agentLayer),
        Effect.tapCause((cause) => Effect.logError("session failed", cause)),
      ),
    );
    return { fetch: handleRequest(controller) };
  });
