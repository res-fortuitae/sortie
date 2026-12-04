/**
 * Maps the runner's `RunnerEvent`s onto the source app's `Reporter`.
 *
 * The runner pushes a turn's work *before* reporting the turn
 * (`Pushed`/`NothingToPush`, then `TurnCompleted`), so by the time an answer
 * goes out the pull request is known and is mentioned in it. Reporter
 * failures are logged, never fatal: losing one activity must not kill a
 * session.
 */
import type { Reporter, RunnerEvent } from "@sortie/core";
import * as Effect from "effect/Effect";
import { withPullRequest } from "./SessionModel.ts";

export interface TurnState {
  readonly prUrl: string | null;
  readonly prNumber: number | null;
}

export interface PullRequestRef {
  readonly number: number;
  readonly url: string;
}

/** What the session engine must do after an event was reported. */
export type Directive =
  /** Runner connected: flush queued prompts. */
  | { readonly _tag: "Connected" }
  /** Plain activity (bump timers only). */
  | { readonly _tag: "Activity" }
  /** The agent finished a turn; `costUsd` is the runner's reported total. */
  | { readonly _tag: "TurnCompleted"; readonly costUsd: number }
  /** The runner failed irrecoverably: tear the VM down. */
  | { readonly _tag: "Terminate"; readonly message: string };

export interface Applied {
  readonly state: TurnState;
  readonly directive: Directive;
}

export interface RunnerEventDeps<R = never> {
  readonly reporter: Reporter;
  /** Find or open the session's PR for `branch` (undefined if impossible). */
  readonly ensurePullRequest: (branch: string) => Effect.Effect<PullRequestRef | undefined, never, R>;
}

const safely = (label: string, effect: Effect.Effect<void, unknown>): Effect.Effect<void> =>
  effect.pipe(Effect.catchCause((cause) => Effect.logWarning(`reporter.${label} failed`, cause)));

export const applyRunnerEvent = <R = never>(
  event: RunnerEvent,
  state: TurnState,
  deps: RunnerEventDeps<R>,
): Effect.Effect<Applied, never, R> => {
  const { reporter } = deps;
  const activity = (next: TurnState = state): Applied => ({ state: next, directive: { _tag: "Activity" } });
  switch (event._tag) {
    case "Hello":
      return Effect.succeed({ state, directive: { _tag: "Connected" } });
    case "Heartbeat":
    case "NothingToPush":
    case "Pushing":
    case "Checkpoint":
    case "Usage":
      return Effect.succeed(activity());
    case "Thought":
      return safely("thought", reporter.thought(event.text, { ephemeral: event.ephemeral })).pipe(
        Effect.as(activity()),
      );
    case "Action":
      return safely(
        "action",
        event.result === undefined
          ? reporter.action(event.tool, event.parameter)
          : reporter.action(event.tool, event.parameter, event.result),
      ).pipe(Effect.as(activity()));
    case "Pushed":
      return Effect.gen(function* () {
        const pr = yield* deps.ensurePullRequest(event.branch);
        if (!pr || pr.url === state.prUrl) return activity();
        yield* safely("addLink", reporter.addLink({ label: `Pull request #${pr.number}`, url: pr.url }));
        return activity({ prUrl: pr.url, prNumber: pr.number });
      });
    case "PushFailed":
      return safely("action", reporter.action("git", `push ${event.branch}`, `Error: ${event.message}`)).pipe(
        Effect.as(activity()),
      );
    case "RescueUploaded":
      return safely("thought", reporter.thought("The work could not be pushed; a copy was stored.")).pipe(
        Effect.as(activity()),
      );
    case "RescueFailed":
      return safely("error", reporter.error(`The work could not be pushed or stored: ${event.message}`)).pipe(
        Effect.as(activity()),
      );
    case "RateLimited":
      return event.status === "allowed"
        ? Effect.succeed(activity())
        : safely("thought", reporter.thought(`Claude rate limit: ${event.status}.`)).pipe(Effect.as(activity()));
    case "TurnCompleted":
      return Effect.gen(function* () {
        if (event.isError) {
          yield* safely("error", reporter.error(event.text || "The agent stopped with an error."));
        } else {
          yield* safely("response", reporter.response(withPullRequest(event.text, state.prUrl)));
        }
        return { state, directive: { _tag: "TurnCompleted", costUsd: event.costUsd } };
      });
    case "Failed":
      return safely("error", reporter.error(`The sandbox failed: ${event.message}`)).pipe(
        Effect.as({ state, directive: { _tag: "Terminate", message: event.message } }),
      );
  }
};
