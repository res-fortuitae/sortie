import {
  CredentialVault,
  IdempotencyStore,
  type Sandbox,
  SandboxId,
  SandboxLedger,
  SandboxProvider,
  SandboxUnavailable,
  SessionKey,
} from "@sortie/core";
import {
  layerCredentialVaultMemory,
  layerIdempotencyMemory,
  layerSandboxLedgerMemory,
  layerSandboxProviderTest,
  TestSandboxes,
} from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { judge, ORPHAN_GRACE_MS, OVERDUE_GRACE_MS, SessionSweeps, sweep } from "../src/Sweeper.ts";

const key = SessionKey.make("s1");
const vm = (id: string, overrides: Partial<Sandbox> = {}): Sandbox => ({
  sandboxId: SandboxId.make(id),
  state: "ready",
  environmentId: "sample",
  sessionKey: "s1",
  createdAt: 0,
  reason: null,
  ...overrides,
});
const entry = (id: string, deadline: number) => ({ sessionKey: key, sandboxId: SandboxId.make(id), environmentId: "sample", deadline });

describe("judge", () => {
  const reasons = (sandboxes: ReadonlyArray<Sandbox>, entries: Parameters<typeof judge>[1], now: number) =>
    judge(sandboxes, entries, now).map((verdict) => verdict.reason);

  test("a stopped or failed VM goes at once, registered or not", () => {
    expect(reasons([vm("a", { state: "gone" }), vm("b", { state: "failed" })], [entry("a", 1e12)], 1)).toEqual(["ended", "ended"]);
  });
  test("an unregistered VM goes after its grace; one of unknown age stays", () => {
    expect(reasons([vm("a")], [], ORPHAN_GRACE_MS)).toEqual([]);
    expect(reasons([vm("a")], [], ORPHAN_GRACE_MS + 1)).toEqual(["orphan"]);
    expect(reasons([vm("a", { createdAt: null })], [], 1e12)).toEqual([]);
  });
  test("an overdue VM goes after the longest stop", () => {
    expect(reasons([vm("a")], [entry("a", 100)], 100 + OVERDUE_GRACE_MS)).toEqual([]);
    expect(reasons([vm("a")], [entry("a", 100)], 101 + OVERDUE_GRACE_MS)).toEqual(["overdue"]);
  });
});


const run = <A, E>(
  effect: Effect.Effect<A, E, SandboxProvider | TestSandboxes | SandboxLedger | IdempotencyStore | CredentialVault | SessionSweeps>,
  swept: Ref.Ref<ReadonlyArray<string>> = Ref.makeUnsafe<ReadonlyArray<string>>([]),
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          layerSandboxProviderTest,
          layerSandboxLedgerMemory,
          layerIdempotencyMemory,
          layerCredentialVaultMemory(),
          Layer.succeed(SessionSweeps, {
            sweep: (sessionKey) =>
              Ref.update(swept, (all) => [...all, sessionKey]).pipe(Effect.andThen(Effect.die(new Error("one bad session")))),
          }),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  );

const create = (id: string) =>
  SandboxProvider.pipe(
    Effect.flatMap((provider) =>
      provider.create({ idempotencyKey: id, sessionKey: SessionKey.make(id), environmentId: "sample", autoStopSeconds: 60 }),
    ),
  );

describe("sweep", () => {
  test("deletes orphans, follows their deletion, keeps the rest, and survives a bad session", () => {
    const swept = Ref.makeUnsafe<ReadonlyArray<string>>([]);
    return run(
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        const ledger = yield* SandboxLedger;
        const kept = yield* create("kept");
        yield* create("lost");
        yield* ledger.register({ sessionKey: SessionKey.make("kept"), sandboxId: kept.sandboxId, environmentId: "sample", deadline: 1e12 });
        yield* TestClock.adjust(ORPHAN_GRACE_MS + 1);
        expect(yield* sweep).toMatchObject({ registered: 1, deleted: [{ reason: "orphan", sessionKey: "lost" }], confirmed: 0 });
        expect((yield* sandboxes.live).map((sandbox) => sandbox.sandboxId)).toEqual([kept.sandboxId]);
        expect((yield* ledger.deletions).length).toBe(1);
        yield* sandboxes.completeDeletions;
        expect((yield* sweep).confirmed).toBe(1);
        expect(yield* ledger.deletions).toEqual([]);
        expect((yield* Ref.get(swept)).length).toBe(2);
      }),
      swept,
    );
  });

  test("a failing delete is tried again next time", () =>
    run(
      Effect.gen(function* () {
        const sandboxes = yield* TestSandboxes;
        yield* create("lost");
        yield* sandboxes.failTerminates(new SandboxUnavailable({ operation: "terminate", message: "502" }));
        yield* TestClock.adjust(ORPHAN_GRACE_MS + 1);
        expect((yield* sweep).deleted).toEqual([]);
        expect((yield* sweep).deleted.length).toBe(1);
      }),
    ));

  test("expires idempotency keys and reports a token about to expire", () =>
    run(
      Effect.gen(function* () {
        const idempotency = yield* IdempotencyStore;
        const vault = yield* CredentialVault;
        yield* idempotency.claim({ scope: "s", key: "k", bodyHash: "h" });
        yield* vault.setClaudeToken({ token: Redacted.make("t"), label: "x", createdAt: 0, expiresAt: 40 * 86_400_000 });
        expect(yield* sweep).toMatchObject({ expiredKeys: 0, tokenExpiresInDays: null });
        yield* TestClock.adjust("20 days");
        expect(yield* sweep).toMatchObject({ expiredKeys: 1, tokenExpiresInDays: 20 });
        yield* TestClock.adjust("30 days");
        expect((yield* sweep).tokenExpiresInDays).toBe(0);
      }),
    ));
});
