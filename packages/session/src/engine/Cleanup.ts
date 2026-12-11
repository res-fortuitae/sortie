/** What a run leaves behind in the deployment's stores. */
import { CredentialCooldowns, DurableStore, SessionSlots } from "@sortie/core";
import { BranchLeases } from "../services.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Machine from "../Machine.ts";
import { type SessionRecord, type SessionState, TERMINAL } from "../Record.ts";
import { RunCredentials } from "./Credentials.ts";
import { type Op, SessionCommit } from "./SessionCommit.ts";

export class Cleanup extends Context.Service<
  Cleanup,
  {
    readonly cooldown: (record: SessionRecord) => Op<unknown>;
    readonly releaseSlot: (record: SessionRecord) => Op<unknown>;
    /** Give the branch's write lease back once the session is terminal. */
    readonly releaseLease: (record: SessionRecord) => Op<unknown>;
    readonly removeCredentials: (record: SessionRecord) => Op<unknown>;
    readonly forget: (record: SessionRecord) => Op<unknown>;
  }
>()("@sortie/session/Cleanup") {}

export const layerCleanup: Layer.Layer<
  Cleanup,
  never,
  SessionCommit | CredentialCooldowns | SessionSlots | RunCredentials | BranchLeases
> = Layer.effect(
  Cleanup,
  Effect.gen(function* () {
    const sessions = yield* SessionCommit;
    const cooldowns = yield* CredentialCooldowns;
    const slots = yield* SessionSlots;
    const credentials = yield* RunCredentials;
    const leases = yield* BranchLeases;

    const attempt = (effect: Op<void>, done: (state: SessionState) => SessionState) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () => Effect.fail(new DurableStore.StoreError({ operation: "cleanup", key: "", message: "timed out" })),
        }),
        Effect.matchEffect({
          onSuccess: () => sessions.commit(done),
          onFailure: () => sessions.commit(Machine.cleanupRetry),
        }),
      );

    return Cleanup.of({
      cooldown: (record) =>
        record.cooldownDue === null
          ? Effect.void
          : attempt(cooldowns.extend(Machine.credentialOf(record), record.cooldownDue), Machine.cooldownRecorded),
      // Revived meanwhile: admission acquires it again, so nothing is lost.
      releaseSlot: (record) => attempt(slots.release(record.key), (s) => Machine.slotHeld(s, false)),
      releaseLease: () =>
        Effect.gen(function* () {
          // Read again: revived meanwhile, the lease stays this session's.
          const state = yield* sessions.load;
          const lease = state?.record.lease;
          if (state === null || !TERMINAL.has(state.record.status) || lease === undefined || lease === null || lease.released) return null;
          const { record } = state;
          const release = leases
            .release({ repo: record.repo, branch: record.branch, holder: record.key, generation: lease.generation })
            .pipe(Effect.mapError((error) => new DurableStore.StoreError({ operation: "release-lease", key: record.branch, message: error.message })));
          return yield* attempt(release, Machine.leaseReleased);
        }),
      removeCredentials: (record) =>
        credentials.discard(record.key, (remove) =>
          Effect.gen(function* () {
            const state = yield* sessions.load;
            // A message came meanwhile: the credentials may be its own.
            if (state === null || !TERMINAL.has(state.record.status)) return null;
            return yield* attempt(remove, Machine.credentialsRemoved);
          }),
        ),
      forget: (record) => Effect.andThen(Effect.logInfo(`session ${record.key}: forgotten`), sessions.forget),
    });
  }),
);
