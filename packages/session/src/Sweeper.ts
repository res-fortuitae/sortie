/** The last line: whatever a session lost track of is found and deleted here. */
import {
  CredentialVault,
  IdempotencyStore,
  type LedgerEntry,
  type Sandbox,
  type SandboxId,
  SandboxLedger,
  SandboxProvider,
  SessionKey,
} from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Timing } from "./Limits.ts";

/** A VM may run this long past its deadline (the longest stop included). */
export const OVERDUE_GRACE_MS = 10 * 60 * 1000;
/** An unregistered VM younger than this may still be registering. */
export const ORPHAN_GRACE_MS = 10 * 60 * 1000;

export type SweepReason =
  /** Stopped or failed: session VMs are never resumed. */
  | "ended"
  | "orphan"
  | "overdue";

export interface Verdict {
  readonly sandboxId: SandboxId;
  readonly sessionKey: SessionKey;
  readonly reason: SweepReason;
}

const NO_SESSION = SessionKey.make("none");
const isSessionKey = Schema.is(SessionKey);

/** Pure: which sandboxes must go. */
export const judge = (
  sandboxes: ReadonlyArray<Sandbox>,
  entries: ReadonlyArray<LedgerEntry>,
  now: number,
): ReadonlyArray<Verdict> => {
  const owners = new Map(entries.map((entry) => [entry.sandboxId, entry] as const));
  return sandboxes.flatMap((sandbox) => {
    const entry = owners.get(sandbox.sandboxId);
    const reason: SweepReason | null =
      sandbox.state === "gone" || sandbox.state === "failed"
        ? "ended"
        : entry === undefined
          ? sandbox.createdAt !== null && now - sandbox.createdAt > ORPHAN_GRACE_MS
            ? "orphan"
            : null
          : now > entry.deadline + OVERDUE_GRACE_MS
            ? "overdue"
            : null;
    const labelled = isSessionKey(sandbox.sessionKey) ? sandbox.sessionKey : NO_SESSION;
    return reason === null
      ? []
      : [{ sandboxId: sandbox.sandboxId, sessionKey: entry?.sessionKey ?? labelled, reason }];
  });
};

/** Lets one session re-check itself (its alarm may have been lost). */
export class SessionSweeps extends Context.Service<
  SessionSweeps,
  { readonly sweep: (sessionKey: SessionKey) => Effect.Effect<void> }
>()("@sortie/session/SessionSweeps") {}

export interface SweepReport {
  readonly registered: number;
  readonly deleted: ReadonlyArray<Verdict>;
  readonly confirmed: number;
  readonly expiredKeys: number;
  /** Days until the Claude token expires, when that is soon (or past: 0). */
  readonly tokenExpiresInDays: number | null;
}

const or = <A, E, R>(effect: Effect.Effect<A, E, R>, what: string, fallback: NoInfer<A>): Effect.Effect<A, never, R> =>
  effect.pipe(
    Effect.timeout("2 minutes"),
    Effect.catchCause((cause) => Effect.logError(`sweeper: ${what} failed`, cause).pipe(Effect.as(fallback))),
  );

/** One run. Every part fails alone. */
export const sweep: Effect.Effect<
  SweepReport,
  never,
  SandboxProvider | SandboxLedger | IdempotencyStore | CredentialVault | SessionSweeps
> = Effect.gen(function* () {
  const provider = yield* SandboxProvider;
  const ledger = yield* SandboxLedger;
  const idempotency = yield* IdempotencyStore;
  const vault = yield* CredentialVault;
  const sessions = yield* SessionSweeps;
  const now = yield* Clock.currentTimeMillis;

  // The listing first: a VM registered meanwhile is in the ledger read after it.
  const sandboxes = yield* or(provider.list, "listing sandboxes", []);
  const entries = yield* ledger.entries.pipe(Effect.option);
  const verdicts = entries._tag === "None" ? [] : judge(sandboxes, entries.value, now);
  const deleted = yield* Effect.forEach(verdicts, (verdict) =>
    or(
      provider.terminate(verdict.sandboxId).pipe(
        Effect.flatMap((deletion) => ledger.deleting(verdict.sessionKey, deletion)),
        Effect.tap(() => Effect.logWarning(`sweeper: deleted ${verdict.reason} VM ${verdict.sandboxId}`)),
        Effect.as([verdict]),
      ),
      `deleting ${verdict.sandboxId}`,
      [],
    ),
  );

  const pending = yield* or(ledger.deletions, "reading deletions", []);
  const confirmed: ReadonlyArray<number> = yield* Effect.forEach(
    pending,
    (deletion) =>
      or(Effect.gen(function* () {
        if ((yield* provider.deletionStatus(deletion)) !== "completed") return 0;
        const left = yield* provider.get(deletion.sandboxId).pipe(
          Effect.as(true),
          Effect.catchTag("SandboxNotFound", () => Effect.succeed(false)),
        );
        if (left) return 0;
        yield* ledger.confirmed(deletion.sandboxId);
        return 1;
      }), `checking the deletion of ${deletion.sandboxId}`, 0),
    { concurrency: 5 },
  );

  // Sessions own their cleanup (slot, status, events): let each re-check.
  yield* Effect.forEach(
    entries._tag === "None" ? [] : entries.value,
    (entry) => or(sessions.sweep(entry.sessionKey), `session ${entry.sessionKey}`, undefined),
    { concurrency: 5, discard: true },
  );

  const expiredKeys = yield* or(idempotency.expire, "expiring idempotency keys", 0);
  const expiresAt = yield* vault.claudeToken.pipe(
    Effect.map((token) => token.expiresAt),
    Effect.catchTag("CredentialExpired", (error) => Effect.succeed(error.expiredAt)),
    Effect.orElseSucceed(() => null),
  );
  const tokenExpiresInDays =
    expiresAt === null || expiresAt - now > Timing.tokenWarningMs ? null : Math.max(0, Math.ceil((expiresAt - now) / 86_400_000));
  if (tokenExpiresInDays !== null) {
    yield* Effect.logWarning(`sweeper: the Claude token expires in ${tokenExpiresInDays} day(s)`);
  }
  return {
    registered: entries._tag === "None" ? 0 : entries.value.length,
    deleted: deleted.flat(),
    confirmed: confirmed.reduce((sum, n) => sum + n, 0),
    expiredKeys,
    tokenExpiresInDays,
  };
});
