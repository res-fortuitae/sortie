/**
 * The cron sweeper's decisions (pure) and its run loop.
 *
 * Every 5 minutes: list each environment's Boat sandboxes (by the
 * `sortie.env` label), delete any sandbox that
 * no session has registered (after a short startup grace) or that is past
 * its registered deadline (plus grace), then let every registered session
 * re-check its own timers (`SessionDO.sweep`).
 */
import * as Effect from "effect/Effect";
import type { SandboxItem, SweeperSandboxOps } from "./Sandboxes.ts";
import type { RegistryEntry, RegistryRpc, SessionRpc } from "./Rpc.ts";

export const SWEEP_CRON = "*/5 * * * *";
/** A VM may run this long past its deadline before the sweeper kills it. */
export const DEADLINE_GRACE_MS = 5 * 60 * 1000;
/** An unregistered VM younger than this may still be registering. */
export const STARTUP_GRACE_MS = 2 * 60 * 1000;

const GONE = new Set(["TERMINATED", "TERMINATING"]);

export interface Verdict {
  readonly sandboxId: string;
  readonly reason: "orphan" | "overdue";
  readonly sessionKey?: string;
}

export const judge = (
  items: ReadonlyArray<SandboxItem>,
  registered: ReadonlyArray<RegistryEntry>,
  now: number,
): ReadonlyArray<Verdict> => {
  const byVm = new Map(registered.map((entry) => [entry.sandboxId, entry] as const));
  const verdicts: Verdict[] = [];
  for (const item of items) {
    if (GONE.has(item.state)) continue;
    const entry = byVm.get(item.sandboxId);
    if (!entry) {
      if (now - item.startedAt > STARTUP_GRACE_MS) verdicts.push({ sandboxId: item.sandboxId, reason: "orphan" });
    } else if (now > entry.deadline + DEADLINE_GRACE_MS) {
      verdicts.push({ sandboxId: item.sandboxId, reason: "overdue", sessionKey: entry.sessionKey });
    }
  }
  return verdicts;
};

export interface SweepDeps {
  readonly registry: RegistryRpc;
  readonly sessions: (key: string) => SessionRpc;
  readonly environments: ReadonlyArray<{ readonly id: string; readonly ops: SweeperSandboxOps }>;
}

export const sweep = (deps: SweepDeps) =>
  Effect.gen(function* () {
    const now = Date.now();
    const registered = yield* deps.registry.list();
    let terminated = 0;
    for (const env of deps.environments) {
      const items = yield* env.ops.list().pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`sweeper: listing ${env.id} failed`, cause).pipe(Effect.as([] as ReadonlyArray<SandboxItem>)),
        ),
      );
      for (const verdict of judge(items, registered.filter((e) => e.envId === env.id), now)) {
        yield* Effect.logWarning(`sweeper: terminating ${verdict.reason} VM ${verdict.sandboxId}`);
        yield* env.ops.terminate(verdict.sandboxId).pipe(
          Effect.tap(() => Effect.sync(() => void terminated++)),
          Effect.catchCause((cause) => Effect.logError(`sweeper: terminate ${verdict.sandboxId} failed`, cause)),
        );
      }
    }
    // Sessions own their cleanup (slot, registry, status): let each re-check.
    yield* Effect.forEach(
      registered,
      (entry) =>
        deps
          .sessions(entry.sessionKey)
          .sweep()
          .pipe(Effect.catchCause((cause) => Effect.logError(`sweeper: ${entry.sessionKey} sweep failed`, cause))),
      { concurrency: 5, discard: true },
    );
    yield* Effect.logInfo(`sweeper: ${registered.length} registered, ${terminated} terminated`);
  });
