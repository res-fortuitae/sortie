/**
 * Gets work off the VM: commit, push (retrying what can pass), and what no push
 * holds, or one refused for good, to the rescue store. Never fails; what happened is
 * reported on the control channel. One operation at a time.
 */
import type { RunnerEvent } from "@sortie/core";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { Control } from "./Control.ts";
import { isTransientPushFailure } from "./PushFailure.ts";
import { RescueUploader } from "./Rescue.ts";
import { StartedSession } from "./StartedSession.ts";
import { truncate } from "./Text.ts";
import { GitError, type Leftovers, type PushError, type RescueArtifact, Workspace, type WorkspaceState } from "./Workspace.ts";

export class Publisher extends Context.Service<
  Publisher,
  {
    /**
     * Commit and push the finished work, or rescue it. Returns why the work target refused the push when it did (a
     * moved head, or a write lease another session holds): the work is rescued, never forced over.
     */
    readonly publish: (message: string) => Effect.Effect<PublishRefusal | null>;
    /** Push work in progress. Skipped, not rescued, when it cannot be pushed now. */
    readonly checkpoint: Effect.Effect<void>;
  }
>()("@sortie/runner/Publisher") {}

export interface PublishRefusal {
  readonly code: "work_target_moved" | "work_target_busy";
  readonly message: string;
}

/** A push refused by the work target itself, as opposed to transport or policy noise. */
export const targetRefusal = (error: GitError | PushError): PublishRefusal | null => {
  if (error._tag !== "PushError") return null;
  if (/write lease/i.test(error.message)) {
    return { code: "work_target_busy", message: "The work branch's write lease is held by another session; nothing was pushed (the work was rescued)." };
  }
  if (error.reason === "non_fast_forward") {
    return { code: "work_target_moved", message: "The work branch moved since this session checked it out; nothing was overwritten (the work was rescued)." };
  }
  return null;
};

export const PUSH_RETRIES = 3;
const retryDelay = (attempt: number) => Duration.seconds(2 ** attempt);
const CHECKPOINT_MESSAGE = "wip: checkpoint";
const LEFT_BEHIND = "what was done is on another branch, in the stash or in a repository of its own, or git will not commit it";
const MAX_MESSAGE = 2000;
/** Within the grace a push gives a stop. */
const SCAN_TIMEOUT = "30 seconds";

export const layerPublisher: Layer.Layer<Publisher, never, StartedSession | Control | Workspace | RescueUploader> =
  Layer.effect(
    Publisher,
    Effect.gen(function* () {
      const session = yield* StartedSession;
      const control = yield* Control;
      const workspace = yield* Workspace;
      const uploader = yield* RescueUploader;
      const lock = yield* Semaphore.make(1);
      /** Commits checkpoints pushed since the last `Pushed`. */
      const checkpointed = yield* Ref.make(0);
      /** A push was refused for good: checkpoints would only repeat it. */
      const refused = yield* Ref.make(false);
      const { branch } = session.repo;
      const { coAuthors } = session.git;

      const pushFailed = (error: GitError | PushError, attempt: number, final: boolean): RunnerEvent => ({
        _tag: "PushFailed",
        branch,
        reason: error._tag === "PushError" ? error.reason : "unknown",
        message: truncate(error.message, MAX_MESSAGE),
        attempt,
        final,
      });

      const rescueFailed = (message: string) =>
        control.send({ _tag: "RescueFailed", message: truncate(message, MAX_MESSAGE) });

      const upload = (artifacts: ReadonlyArray<RescueArtifact>) =>
        Effect.forEach(
          artifacts,
          (artifact) =>
            uploader.upload(artifact).pipe(
              Effect.matchEffect({
                onSuccess: ({ kind, key, bytes, headSha }) =>
                  control.send({ _tag: "RescueUploaded", kind, key, bytes, headSha }),
                onFailure: (error) => rescueFailed(error.message),
              }),
            ),
          { discard: true },
        );

      /** Instead of a push. */
      const rescue = workspace.rescue.pipe(
        Effect.flatMap(({ artifacts, missed }) =>
          artifacts.length === 0 && missed.length === 0
            ? rescueFailed("nothing to rescue was found")
            : upload(artifacts).pipe(Effect.andThen(Effect.forEach(missed, rescueFailed, { discard: true }))),
        ),
        Effect.catch((error) => rescueFailed(error.message)),
      );

      /** Beside a push: what cannot be looked into is only warned of. */
      const leftovers: Effect.Effect<Leftovers> = workspace.rescue.pipe(
        Effect.timeoutOrElse({
          duration: SCAN_TIMEOUT,
          orElse: () => Effect.fail(new GitError({ operation: "rescue", message: "timed out" })),
        }),
        Effect.catch((error) => Effect.succeed({ artifacts: [], missed: [error.message] })),
        Effect.tap(({ missed }) =>
          Effect.forEach(missed, (message) => Effect.logWarning("not looked at for work left behind", message), { discard: true }),
        ),
      );

      const pushOnce = (state: WorkspaceState, attempt: number) =>
        control
          .send({ _tag: "Pushing", branch, attempt })
          .pipe(Effect.andThen(workspace.push(state.headSha)));

      const giveUp = (error: GitError | PushError, attempt: number): Effect.Effect<PublishRefusal | null> =>
        Ref.set(refused, true).pipe(
          Effect.andThen(control.send(pushFailed(error, attempt, true))),
          Effect.andThen(rescue),
          Effect.as(targetRefusal(error)),
        );

      const pushed = (state: WorkspaceState, commits: number) =>
        Effect.gen(function* () {
          yield* Ref.set(checkpointed, 0);
          yield* Ref.set(refused, false);
          const { artifacts, missed } = yield* leftovers;
          const dirty = state.dirty || artifacts.length > 0 || missed.length > 0;
          yield* control.send({ _tag: "Pushed", branch, headSha: state.headSha, commits, dirty });
          yield* upload(artifacts);
        });

      const notPushed = (state: WorkspaceState) =>
        Effect.gen(function* () {
          const { artifacts, missed } = yield* leftovers;
          if (artifacts.length > 0) {
            yield* control.send(pushFailed(new GitError({ operation: "push", message: LEFT_BEHIND }), 1, true));
            return yield* upload(artifacts);
          }
          if (state.dirty) yield* Effect.logWarning("git can neither commit nor diff some of the changes");
          yield* control.send({ _tag: "NothingToPush", clean: !state.dirty && missed.length === 0 });
        });

      const pushRetrying = (state: WorkspaceState, commits: number, attempt = 1): Effect.Effect<PublishRefusal | null> =>
        pushOnce(state, attempt).pipe(
          Effect.matchEffect({
            onSuccess: () => pushed(state, commits).pipe(Effect.as(null)),
            onFailure: (error) =>
              isTransientPushFailure(error.reason) && attempt <= PUSH_RETRIES
                ? control.send(pushFailed(error, attempt, false)).pipe(
                    Effect.andThen(Effect.sleep(retryDelay(attempt))),
                    Effect.andThen(pushRetrying(state, commits, attempt + 1)),
                  )
                : giveUp(error, attempt),
          }),
        );

      const publish = (message: string) =>
        Effect.gen(function* () {
          yield* workspace.commitAll(message, coAuthors);
          const state = yield* workspace.state;
          const commits = state.ahead + (yield* Ref.get(checkpointed));
          if (state.ahead > 0) return yield* pushRetrying(state, commits);
          yield* commits > 0 ? pushed(state, commits) : notPushed(state);
          return null;
        }).pipe(
          Effect.catch((error) => giveUp(error, 1)),
          Semaphore.withPermit(lock),
        );

      const checkpoint = Effect.gen(function* () {
        if (yield* Ref.get(refused)) return;
        const before = yield* workspace.state;
        if (before.busy || (!before.dirty && before.ahead === 0)) return;
        yield* workspace.commitAll(CHECKPOINT_MESSAGE, coAuthors);
        const state = yield* workspace.state;
        if (state.ahead === 0) return;
        yield* pushOnce(state, 1).pipe(
          Effect.matchEffect({
            onSuccess: () =>
              Ref.update(checkpointed, (count) => count + state.ahead).pipe(
                Effect.andThen(control.send({ _tag: "Checkpoint", branch, headSha: state.headSha })),
              ),
            onFailure: (error) =>
              Ref.set(refused, !isTransientPushFailure(error.reason)).pipe(
                Effect.andThen(control.send(pushFailed(error, 1, false))),
              ),
          }),
        );
      }).pipe(
        // The agent may be using git at this moment; the next tick tries again.
        Effect.catch((error) => Effect.logWarning("checkpoint skipped", error.message)),
        Semaphore.withPermit(lock),
      );

      return session.agent.bundle.spec.git.push
        ? Publisher.of({ publish, checkpoint })
        : Publisher.of({ publish: () => control.send({ _tag: "NothingToPush" }).pipe(Effect.as(null)), checkpoint: Effect.void });
    }),
  );
