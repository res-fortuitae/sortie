/**
 * The turns of one agent session.
 *
 * Everything that can happen (agent events, commands, timers) arrives in one
 * mailbox, so nothing is lost to a race. Prompts are fed one at a time: each
 * gets exactly one `TurnCompleted`, after its work was published.
 */
import { Limits, type SessionErrorCode } from "@sortie/core";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import {
  type AgentError,
  type AgentEvent,
  AgentFailure,
  type AgentRateLimit,
  type AgentSessionHandle,
  type TurnEnded,
} from "./AgentRunner.ts";
import { turnCommitMessage } from "./CommitMessage.ts";
import { Control } from "./Control.ts";
import { Publisher } from "./Publisher.ts";
import { StartedSession } from "./StartedSession.ts";
import { Workspace } from "./Workspace.ts";

export type Mail =
  | { readonly _tag: "Prompt"; readonly text: string }
  | { readonly _tag: "Stop" }
  | { readonly _tag: "Ended"; readonly turn: TurnEnded }
  | { readonly _tag: "Limited"; readonly resetsAt: number | undefined }
  | { readonly _tag: "TurnsExhausted" }
  | { readonly _tag: "Exited"; readonly cause: Cause.Cause<AgentError> | undefined }
  /** Timers name their turn: one that fires late concerns nobody. */
  | { readonly _tag: "TurnTimeout"; readonly turn: number }
  | { readonly _tag: "GraceOver"; readonly turn: number };

/** How long an interrupted turn may take to end. */
const INTERRUPT_GRACE = Duration.seconds(30);
/** Model calls between `Usage` reports inside a turn. */
const USAGE_EVERY = 10;

type Interruption = "stop" | "timeout" | "limited" | "turns";

interface Refusal {
  readonly code: SessionErrorCode;
  readonly text: string;
  /** Epoch ms; absent for good. */
  readonly until?: number;
}

const LIMITED_TEXT = "Claude's usage limit was reached.";
const TURNS_TEXT = "Stopped: the maximum number of turns was reached.";

const interruptedTurn = (turn: TurnEnded, interruption: Interruption): TurnEnded => {
  switch (interruption) {
    case "stop": {
      // The error an interrupted turn reports is not one.
      const { code: _code, ...rest } = turn;
      return turn.isError ? { ...rest, text: "Stopped.", isError: false } : turn;
    }
    case "timeout":
      return turn.isError ? { ...turn, text: "Stopped: the turn took too long.", code: "turn_timeout" } : turn;
    case "limited":
      return turn.isError ? { ...turn, text: LIMITED_TEXT, code: "rate_limited" } : turn;
    case "turns":
      return turn.isError ? { ...turn, text: TURNS_TEXT, code: "budget_exhausted" } : turn;
  }
};

const isLimiting = (limit: AgentRateLimit) => limit.status === "rejected" || limit.usingOverage;

export const converse = (options: {
  readonly agent: AgentSessionHandle;
  readonly mailbox: Queue.Queue<Mail>;
  readonly firstPrompt: string;
}) =>
  Effect.gen(function* () {
    const session = yield* StartedSession;
    const control = yield* Control;
    const publisher = yield* Publisher;
    const workspace = yield* Workspace;
    const { agent, mailbox } = options;
    const { limits } = session.agent.bundle.spec;
    const maxTurns = Math.min(session.agent.maxTurns, limits.maxTurns ?? Infinity);
    const turnTimeout = Duration.seconds(limits.maxTurnSeconds ?? Limits.maxTurnSeconds);
    const usage = yield* Ref.make({ costUsd: 0, numTurns: 0 });
    /** An older control plane refuses a frame it does not know: live model reports only where accepted. */
    const liveModels = session.accepts?.includes("ModelObserved") === true;

    const onEvent = (event: AgentEvent) =>
      Effect.gen(function* () {
        switch (event._tag) {
          case "Thought":
          case "Action":
            return yield* control.send(event);
          case "Usage": {
            yield* Ref.set(usage, { costUsd: event.costUsd, numTurns: event.numTurns });
            if (event.numTurns % USAGE_EVERY === 0) yield* control.send(event);
            // The SDK counts its own limit per prompt; this one is the session's.
            if (event.numTurns > maxTurns) yield* Queue.offer(mailbox, { _tag: "TurnsExhausted" });
            return;
          }
          case "ModelsObserved":
            return liveModels ? yield* control.send({ _tag: "ModelObserved", models: event.models }) : undefined;
          case "RateLimit": {
            const { _tag, ...limit } = event;
            yield* control.send({ _tag: "RateLimited", ...limit });
            if (isLimiting(limit)) yield* Queue.offer(mailbox, { _tag: "Limited", resetsAt: limit.resetsAt });
            return;
          }
          case "TurnEnded": {
            const { _tag, ...turn } = event;
            yield* Ref.set(usage, { costUsd: turn.costUsd, numTurns: turn.numTurns });
            yield* Queue.offer(mailbox, { _tag: "Ended", turn });
          }
        }
      });

    yield* agent.events.pipe(
      Stream.runForEach(onEvent),
      Effect.matchCauseEffect({
        onSuccess: () => Queue.offer(mailbox, { _tag: "Exited", cause: undefined }),
        onFailure: (cause) => Queue.offer(mailbox, { _tag: "Exited", cause }),
      }),
      Effect.forkScoped,
    );

    const complete = (prompt: string, turn: TurnEnded) =>
      Effect.gen(function* () {
        const refusal = yield* publisher.publish(turnCommitMessage(prompt, turn.text));
        const inspected = yield* workspace.inspected;
        yield* control.send({ _tag: "Usage", costUsd: turn.costUsd, numTurns: turn.numTurns });
        // A refused compare-and-swap or write lease is the turn's error: nothing was written over anyone's work.
        const reported: TurnEnded = refusal === null || turn.isError
          ? turn
          : { ...turn, isError: true, code: refusal.code, text: `${turn.text}\n\n${refusal.message}`.trim() };
        yield* control.send({ _tag: "TurnCompleted", ...reported, ...(inspected === null ? {} : { inspected }) });
      });

    /** Publish what a dying session has, then die of `cause`. */
    const abandon = (prompt: string, cause: Cause.Cause<AgentError>) =>
      publisher.publish(turnCommitMessage(prompt, "")).pipe(Effect.andThen(Effect.failCause(cause)));

    const runTurn = (number: number, prompt: string, request: string, queued: Array<string>) =>
      Effect.gen(function* () {
        const after = (delay: Duration.Duration, mail: Mail) =>
          Effect.sleep(delay).pipe(Effect.andThen(Queue.offer(mailbox, mail)), Effect.forkScoped);
        let interruption: Interruption | undefined;
        let stopping = false;
        let resetsAt: number | undefined;

        yield* after(turnTimeout, { _tag: "TurnTimeout", turn: number });
        yield* agent.prompt(prompt);

        const interrupt = (reason: Interruption) =>
          Effect.gen(function* () {
            if (interruption !== undefined) return;
            interruption = reason;
            yield* after(INTERRUPT_GRACE, { _tag: "GraceOver", turn: number });
            yield* Effect.forkScoped(agent.interrupt);
          });

        /** The turn never reported back. */
        const unreported = Effect.gen(function* () {
          const totals = yield* Ref.get(usage);
          return { text: "", isError: true, ...totals } satisfies TurnEnded;
        });

        const settle = (turn: TurnEnded, alive: boolean) =>
          Effect.gen(function* () {
            const reported = interruption === undefined ? turn : interruptedTurn(turn, interruption);
            yield* complete(request, reported);
            return { turn: reported, alive, stopping, interruption, resetsAt };
          });

        while (true) {
          const mail = yield* Queue.take(mailbox);
          switch (mail._tag) {
            case "Prompt":
              queued.push(mail.text);
              break;
            case "Stop":
              stopping = true;
              yield* interrupt("stop");
              break;
            case "Limited":
              resetsAt = mail.resetsAt;
              yield* interrupt("limited");
              break;
            case "TurnsExhausted":
              yield* interrupt("turns");
              break;
            case "TurnTimeout":
              if (mail.turn === number) yield* interrupt("timeout");
              break;
            case "GraceOver":
              if (mail.turn === number) return yield* settle(yield* unreported, false);
              break;
            case "Ended":
              return yield* settle(mail.turn, true);
            case "Exited":
              if (mail.cause !== undefined && interruption === undefined) return yield* abandon(request, mail.cause);
              if (interruption === undefined) {
                return yield* abandon(
                  request,
                  Cause.fail(new AgentFailure({ message: "The agent process exited unexpectedly." })),
                );
              }
              return yield* settle(yield* unreported, false);
          }
        }
      }).pipe(Effect.scoped);

    const refusalAfter = (
      interruption: Interruption | undefined,
      turn: TurnEnded,
      resetsAt: number | undefined,
    ): Refusal | undefined => {
      if (interruption === "limited" || turn.code === "rate_limited") {
        return { code: "rate_limited", text: LIMITED_TEXT, ...(resetsAt === undefined ? {} : { until: resetsAt }) };
      }
      return interruption === "turns" || turn.numTurns >= maxTurns
        ? { code: "budget_exhausted", text: TURNS_TEXT }
        : undefined;
    };

    /** Answer a prompt without an agent turn. */
    const refuse = (refusal: Refusal) =>
      Ref.get(usage).pipe(
        Effect.flatMap((totals) =>
          complete(lastPrompt, { text: refusal.text, isError: true, code: refusal.code, ...totals }),
        ),
      );

    const queued: Array<string> = [options.firstPrompt];
    let lastPrompt = session.agent.prompt;
    let refusal: Refusal | undefined;
    let number = 0;

    while (true) {
      const prompt = queued.shift();
      if (prompt === undefined) {
        const mail = yield* Queue.take(mailbox);
        switch (mail._tag) {
          case "Prompt":
            queued.push(mail.text);
            break;
          case "Stop":
            return yield* complete(lastPrompt, { text: "Stopped.", isError: false, ...(yield* Ref.get(usage)) });
          case "Limited":
            refusal = {
              code: "rate_limited",
              text: LIMITED_TEXT,
              ...(mail.resetsAt === undefined ? {} : { until: mail.resetsAt }),
            };
            break;
          case "Exited":
            return yield* abandon(
              lastPrompt,
              mail.cause ?? Cause.fail(new AgentFailure({ message: "The agent process exited unexpectedly." })),
            );
        }
        continue;
      }
      if (refusal?.until !== undefined && (yield* Clock.currentTimeMillis) >= refusal.until) refusal = undefined;
      if (refusal !== undefined) {
        yield* refuse(refusal);
        continue;
      }
      number += 1;
      // The first prompt may carry a digest; commits are named after the request itself.
      if (number > 1) lastPrompt = prompt;
      const result = yield* runTurn(number, prompt, lastPrompt, queued);
      if (result.stopping) return;
      if (!result.alive) {
        return yield* new AgentFailure({
          message: "The agent did not respond to an interrupt.",
          code: result.turn.code ?? "runner_failed",
        });
      }
      refusal = refusalAfter(result.interruption, result.turn, result.resetsAt);
    }
  });
