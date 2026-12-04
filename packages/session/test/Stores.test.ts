import { Limits, NoSessionSlot, SandboxId, SessionKey } from "@sortie/core";
import { makeMemoryStore } from "@sortie/testing";
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { makeSandboxLedger, makeSessionSlots, SLOT_STALE_MS } from "../src/Stores.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));
const key = (name: string) => SessionKey.make(name);

test("slots are granted up to the maximum, idempotently, and reclaimed when stale", () =>
  run(
    Effect.gen(function* () {
      const slots = makeSessionSlots(yield* makeMemoryStore, Limits.maxConcurrentSessionsPerTenant);
      const granted = yield* Effect.forEach(
        ["a", "b", "c", "d", "e"],
        (name) => slots.acquire(key(name)).pipe(Effect.as(true), Effect.catchTag("NoSessionSlot", () => Effect.succeed(false))),
        { concurrency: "unbounded" },
      );
      expect(granted.filter((ok) => ok).length).toBe(Limits.maxConcurrentSessionsPerTenant);
      yield* slots.acquire(key("a"));
      yield* slots.release(key("a"));
      yield* slots.acquire(key("d"));
      expect(yield* slots.acquire(key("e")).pipe(Effect.flip)).toBeInstanceOf(NoSessionSlot);
      yield* TestClock.adjust(SLOT_STALE_MS);
      yield* slots.acquire(key("e"));
    }),
  ));

test("the ledger moves a VM from registered to being deleted, only its own", () =>
  run(
    Effect.gen(function* () {
      const ledger = makeSandboxLedger(yield* makeMemoryStore);
      const [old, current] = [SandboxId.make("old"), SandboxId.make("new")];
      yield* ledger.register({ sessionKey: key("s"), sandboxId: current, environmentId: "e", deadline: 1 });
      yield* ledger.deleting(key("s"), { sandboxId: old, operationId: "op" });
      expect((yield* ledger.entries).length).toBe(1);
      yield* ledger.deleting(key("s"), { sandboxId: current, operationId: null });
      expect(yield* ledger.entries).toEqual([]);
      expect((yield* ledger.deletions).length).toBe(2);
      yield* ledger.confirmed(old);
      expect((yield* ledger.deletions).map((deletion) => deletion.sandboxId)).toEqual([current]);
    }),
  ));
