/** One session, end to end: workspace, setup commands, conversation. */
import { SessionErrorCode } from "@sortie/core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type AgentError, AgentRunner } from "./AgentRunner.ts";
import { Checkpointer } from "./Checkpointer.ts";
import { Control } from "./Control.ts";
import { converse, type Mail } from "./Conversation.ts";
import { Host } from "./Host.ts";
import { Isolation, type IsolationUnavailable } from "./Isolation.ts";
import { type ProcessError, shell } from "./Processes.ts";
import { firstPrompt } from "./Prompt.ts";
import { Publisher } from "./Publisher.ts";
import { redactText, sessionSecrets, StartedSession } from "./StartedSession.ts";
import { tail } from "./Text.ts";
import { type AgentSourceRefused, type GitError, Workspace, type WorkTargetRefused } from "./Workspace.ts";

const RUNNER_VERSION = "0.2.0";

export class SessionError extends Schema.TaggedError<SessionError>()("SessionError", {
  code: SessionErrorCode,
  message: Schema.String,
}) {}

export type SessionPhase = "connecting" | "preparing" | "setup" | "agent";

/** Where the running session reports how far it is. */
export class SessionProgress extends Context.Service<
  SessionProgress,
  { readonly set: (phase: SessionPhase) => Effect.Effect<void> }
>()("@sortie/runner/SessionProgress") {}

const SETUP_TIMEOUT = "20 minutes";
const FINAL_DRAIN = "10 seconds";

const runSetup = (command: string) =>
  Effect.gen(function* () {
    const session = yield* StartedSession;
    const control = yield* Control;
    yield* control.send({ _tag: "Action", tool: "setup", parameter: command });
    const host = yield* Host;
    // Setup runs repository code (package scripts) outside the agent's sandbox: only the allowlisted environment,
    // never the runner's own (which holds Boat's credentials).
    const result = yield* shell(command, { cwd: session.repo.workdir, extendEnv: false, env: host.env }).pipe(
      Effect.map(({ exitCode, stdout }) => `exit ${exitCode}\n${stdout}`.trim()),
      Effect.timeoutOrElse({ duration: SETUP_TIMEOUT, orElse: () => Effect.succeed("timed out") }),
    );
    // Reported, not fatal: the agent may fix it.
    yield* control.send({ _tag: "Action", tool: "setup", parameter: command, result: tail(result, 2000) });
  });

const prepare = Effect.gen(function* () {
  const session = yield* StartedSession;
  const control = yield* Control;
  const workspace = yield* Workspace;
  const progress = yield* SessionProgress;
  const { branch, baseBranch } = session.repo;

  yield* progress.set("preparing");
  yield* workspace.prepare;
  const { reused } = yield* workspace.checkoutBranch;
  yield* workspace.verifyAgentSource;
  yield* control.send({
    _tag: "Action",
    tool: "git",
    parameter: `checkout ${branch}`,
    result: reused ? "Continuing the existing branch" : `New branch from ${baseBranch}`,
  });
  const repoNotes = session.agent.bundle.spec.repoConfig === "text" ? yield* workspace.notes : null;
  const git = session.previousTurns.length > 0 ? yield* workspace.summary : { log: "", status: "" };

  yield* progress.set("setup");
  yield* Effect.forEach(session.setupCommands, runSetup, { discard: true });
  return { repoNotes, git };
});

const startAgent = Effect.gen(function* () {
  const session = yield* StartedSession;
  const runner = yield* AgentRunner;
  const progress = yield* SessionProgress;
  const isolation = yield* Isolation;
  yield* isolation.check;
  const { repoNotes, git } = yield* prepare;
  yield* progress.set("agent");
  const agent = yield* runner.start({
    bundle: session.agent.bundle,
    auth: session.agent.auth,
    model: session.agent.model,
    cwd: session.repo.workdir,
    systemPromptAppend: session.agent.systemPromptAppend,
    repoNotes,
    mcp: session.mcp,
    sessionToken: session.sessionToken,
    maxBudgetUsd: session.agent.maxBudgetUsd,
    maxTurns: session.agent.maxTurns,
  });
  const prompt = firstPrompt({ prompt: session.agent.prompt, previousTurns: session.previousTurns, git });
  return { agent, prompt };
});

/** Ends when the session was stopped. */
export const session = Effect.gen(function* () {
  const control = yield* Control;
  const checkpointer = yield* Checkpointer;
  const publisher = yield* Publisher;
  const mailbox = yield* Queue.unbounded<Mail>();
  const stopped = yield* Deferred.make<void>();
  yield* control.send({ _tag: "Hello", runnerVersion: RUNNER_VERSION });
  yield* control.commands.pipe(
    Stream.runForEach((command) =>
      Effect.all([
        Queue.offer(mailbox, command),
        command._tag === "Stop" ? Deferred.succeed(stopped, undefined) : Effect.void,
      ]),
    ),
    Effect.forkScoped,
  );

  const started = yield* Effect.raceFirst(startAgent, Deferred.await(stopped));
  if (started === undefined) {
    yield* control.send({ _tag: "NothingToPush" });
    return yield* control.send({
      _tag: "TurnCompleted",
      text: "Stopped.",
      isError: false,
      costUsd: 0,
      numTurns: 0,
    });
  }
  yield* Effect.forkScoped(checkpointer.run);
  yield* converse({ agent: started.agent, mailbox, firstPrompt: started.prompt }).pipe(
    // A bug must not cost the agent's work: what there is leaves the VM before it is reported.
    Effect.onError((cause) => (Cause.hasDies(cause) ? Effect.ignoreCause(publisher.publish("Interrupted work")) : Effect.void)),
  );
}).pipe(Effect.scoped);

type SessionFailure = AgentError | GitError | ProcessError | AgentSourceRefused | IsolationUnavailable | WorkTargetRefused;

const toSessionError = (error: SessionFailure): SessionError => {
  switch (error._tag) {
    case "AgentAuthMismatch":
      return new SessionError({ code: "claude_auth_mismatch", message: error.message });
    case "AgentFailure":
      return new SessionError({ code: error.code ?? "runner_failed", message: error.message });
    case "IsolationUnavailable":
      return new SessionError({ code: "sandbox_isolation_unavailable", message: error.message });
    case "AgentSourceRefused":
      return new SessionError({ code: "repository_not_allowed", message: error.message });
    case "WorkTargetRefused":
      return new SessionError({ code: error.code, message: error.message });
    case "GitError":
    case "ProcessError":
      return new SessionError({ code: "runner_failed", message: error.message });
  }
};

/** A failure of `effect`, building its layers included, is reported as `Failed`. */
export const reported = <R>(
  effect: Effect.Effect<void, SessionFailure, R>,
): Effect.Effect<void, SessionError, R | Control | StartedSession> =>
  Effect.gen(function* () {
    const control = yield* Control;
    const redact = redactText(sessionSecrets(yield* StartedSession));
    yield* effect.pipe(
      Effect.mapError(toSessionError),
      Effect.catchDefect((defect) =>
        Effect.logError(`session defect: ${redact(Cause.pretty(Cause.die(defect)))}`).pipe(
          Effect.andThen(Effect.fail(new SessionError({ code: "internal", message: "The runner crashed." }))),
        ),
      ),
      Effect.tapError(({ code, message }) => control.send({ _tag: "Failed", message, code })),
      Effect.ensuring(control.drain(FINAL_DRAIN)),
    );
  });
