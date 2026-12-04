/** Finding out what became of a VM, and getting rid of it for good. */
import { SandboxLedger, SandboxProvider, type SandboxDeletion, type SandboxId, type SessionKey } from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Machine from "../Machine.ts";
import { bounded } from "./Bounded.ts";
import { type Op, SessionCommit } from "./SessionCommit.ts";

export class Reclaim extends Context.Service<
  Reclaim,
  {
    readonly probe: (sandboxId: SandboxId) => Op<unknown>;
    readonly terminate: (key: SessionKey, sandboxId: SandboxId) => Op<unknown>;
    readonly verify: (deletion: SandboxDeletion) => Op<unknown>;
  }
>()("@sortie/session/Reclaim") {}

export const layerReclaim: Layer.Layer<Reclaim, never, SessionCommit | SandboxProvider | SandboxLedger> = Layer.effect(
  Reclaim,
  Effect.gen(function* () {
    const { commit } = yield* SessionCommit;
    const provider = yield* SandboxProvider;
    const ledger = yield* SandboxLedger;

    const probe = (sandboxId: SandboxId) =>
      bounded("get", provider.get(sandboxId)).pipe(
        Effect.matchEffect({
          onSuccess: (sandbox) =>
            commit((s, now) =>
              sandbox.state === "gone" || sandbox.state === "failed"
                ? Machine.vmGone(s, sandboxId, sandbox.reason, now)
                : Machine.stillSilent(s, now),
            ),
          onFailure: (error) =>
            commit((s, now) =>
              error._tag === "SandboxNotFound" ? Machine.vmGone(s, sandboxId, "deleted", now) : Machine.stillSilent(s, now),
            ),
        }),
      );

    const terminate = (key: SessionKey, sandboxId: SandboxId) =>
      bounded("terminate", provider.terminate(sandboxId)).pipe(
        Effect.tap((deletion) => ledger.deleting(key, deletion)),
        Effect.matchEffect({
          onSuccess: (deletion) => commit((s, now) => Machine.deletionAccepted(s, deletion, now)),
          onFailure: (error) =>
            Effect.logWarning(`session ${key}: deleting ${sandboxId} failed: ${error.message}`).pipe(
              Effect.andThen(commit((s, now) => Machine.deletionRetry(s, sandboxId, now))),
            ),
        }),
      );

    const verify = (deletion: SandboxDeletion) =>
      Effect.gen(function* () {
        const { sandboxId } = deletion;
        const again = commit((s, now) => Machine.deletionRetry(s, sandboxId, now));
        const status = yield* bounded("deletionStatus", provider.deletionStatus(deletion)).pipe(
          Effect.orElseSucceed(() => "pending" as const),
        );
        if (status !== "completed") return yield* again;
        // "Completed" is believed only once the sandbox itself is gone.
        const left = yield* bounded("get", provider.get(sandboxId)).pipe(
          Effect.as("there" as const),
          Effect.catchTags({
            SandboxNotFound: () => Effect.succeed("gone" as const),
            SandboxUnavailable: () => Effect.succeed("unknown" as const),
          }),
        );
        if (left === "unknown") return yield* again;
        if (left === "there") return yield* commit((s, now) => Machine.deletionReopened(s, sandboxId, now));
        const confirmed = yield* ledger.confirmed(sandboxId).pipe(Effect.result);
        return yield* confirmed._tag === "Failure" ? again : commit((s) => Machine.deletionVerified(s, sandboxId));
      });

    return Reclaim.of({ probe, terminate, verify });
  }),
);
