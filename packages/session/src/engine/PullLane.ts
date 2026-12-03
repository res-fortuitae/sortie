/** Opening the session's pull request. */
import { PullRequests } from "@sortie/core";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Machine from "../Machine.ts";
import { pullRequestBody, pullRequestTitle } from "../Prompt.ts";
import { type Op, SessionCommit } from "./SessionCommit.ts";

const PULL_TIMEOUT = "20 seconds";

export class PullLane extends Context.Service<PullLane, { readonly run: Op<void> }>()("@sortie/session/PullLane") {}

export const layerPullLane: Layer.Layer<PullLane, never, SessionCommit | PullRequests> = Layer.effect(
  PullLane,
  Effect.gen(function* () {
    const { load, commit, input: storedInput } = yield* SessionCommit;
    const pulls = yield* PullRequests;

    const pullLane = Effect.gen(function* () {
      const state = yield* load;
      if (state === null) return null;
      const { record } = state;
      const at = Machine.pullDueAt(record);
      if (at === null || at > (yield* Clock.currentTimeMillis)) return null;
      const input = yield* storedInput;
      if (Option.isNone(input)) return yield* commit((s, now) => Machine.pullFailed(s, { message: "the task is missing", retryable: false }, now));
      return yield* pulls
        .ensure({
          repo: record.repo,
          branch: record.branch,
          title: pullRequestTitle(input.value.task),
          body: pullRequestBody(input.value),
          draft: false,
          source: record.source,
          tenantId: record.tenantId,
          requesterId: record.requesterId,
        })
        .pipe(
          Effect.timeoutOption(PULL_TIMEOUT),
          Effect.exit,
          Effect.flatMap((exit) => {
            if (Exit.isSuccess(exit)) {
              const pull = exit.value;
              return commit((s, now) =>
                Option.isSome(pull)
                  ? Machine.pullOpened(s, pull.value, now)
                  : Machine.pullFailed(s, { message: "timed out", retryable: true }, now),
              );
            }
            const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
            return commit((s, now) =>
              Machine.pullFailed(s, failure ?? { message: "unexpected error", retryable: true }, now),
            );
          }),
        );
    });

    return PullLane.of({ run: Effect.asVoid(pullLane) });
  }),
);
