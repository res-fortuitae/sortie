import { DurableStore, makeCredentialVault, makeIdempotencyStore, makeSessionSlots, SessionKey } from "@sortie/core";
import { describe, expect, test } from "bun:test";
import { memoryKv } from "@sortie/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { storeOver } from "../src/Kv.ts";
import { type CallError, ObjectUnreachable } from "../src/Rpc.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));
const COUNT = DurableStore.storeKey("count", Schema.Int);
const ITEMS = DurableStore.storeFamily("item:", Schema.String);

describe("a DurableStore over RPC", () => {
  test("gets, lists, writes and removes", () =>
    run(
      Effect.gen(function* () {
        const store = storeOver(yield* memoryKv);
        expect(yield* store.get(COUNT)).toEqual(Option.none());
        yield* store.write(["a", "b", "c"].map((name) => DurableStore.put(ITEMS.key(name), name.toUpperCase())));
        expect((yield* store.list(ITEMS, { after: "a", limit: 1 })).map((entry) => entry.value)).toEqual(["B"]);
        yield* store.write([DurableStore.remove(ITEMS.key("b")), DurableStore.put(COUNT, 1)]);
        expect((yield* store.list(ITEMS)).map((entry) => entry.suffix)).toEqual(["a", "c"]);
        yield* store.removeAll;
        expect(yield* store.list(ITEMS)).toEqual([]);
      }),
    ));

  test("concurrent updates from several callers are all counted", () =>
    run(
      Effect.gen(function* () {
        const kv = yield* memoryKv;
        // An RPC is never atomic with the next one.
        const slow = { ...kv, kvGet: (name: string) => Effect.tap(kv.kvGet(name), () => Effect.yieldNow) };
        const increment = Effect.suspend(() =>
          storeOver(slow).modify(COUNT, (current) => [undefined, Option.some(Option.getOrElse(current, () => 0) + 1)]),
        );
        yield* Effect.all(Array.from({ length: 10 }, () => increment), { concurrency: "unbounded" });
        expect(yield* storeOver(kv).get(COUNT)).toEqual(Option.some(10));
      }),
    ));

  test("a failing or malformed object is a StoreError; a bug stays one", () =>
    run(
      Effect.gen(function* () {
        const kv = yield* memoryKv;
        const unreachable = new ObjectUnreachable({ object: "tenant", method: "kvGet" });
        const broken = storeOver({ ...kv, kvGet: () => Effect.fail<CallError>(unreachable) });
        expect(yield* Effect.flip(broken.get(COUNT))).toMatchObject({ _tag: "StoreError", message: "ObjectUnreachable" });
        const buggy = storeOver({ ...kv, kvGet: () => Effect.die(new TypeError("bug")) });
        expect(Exit.hasDies(yield* Effect.exit(buggy.get(COUNT)))).toBe(true);
        yield* kv.kvWrite([{ _tag: "Put", name: "count", value: "x" }]);
        expect((yield* Effect.flip(storeOver(kv).get(COUNT)))._tag).toBe("StoreError");
      }),
    ));

  test("carries the vault, slots and idempotency", () =>
    run(
      Effect.gen(function* () {
        const kv = yield* memoryKv;
        const store = storeOver(kv);
        const vault = makeCredentialVault(store, {
          encryptionKey: Redacted.make("k"),
          bootstrapClaudeToken: Option.none(),
          bootstrapMcpSecrets: {},
        });
        yield* vault.setClaudeToken({ token: Redacted.make("sk-secret"), label: "l", createdAt: 0, expiresAt: null });
        expect(JSON.stringify(yield* kv.kvList("", null, null))).not.toContain("sk-secret");
        expect(Redacted.value((yield* vault.claudeToken).token)).toBe("sk-secret");
        yield* makeSessionSlots(store, 1).acquire(SessionKey.make("a"));
        expect((yield* Effect.flip(makeSessionSlots(storeOver(kv), 1).acquire(SessionKey.make("b"))))._tag).toBe("NoSessionSlot");
        const claim = { scope: "s", key: "k", bodyHash: "" };
        expect((yield* makeIdempotencyStore(store).claim(claim))._tag).toBe("Claimed");
        expect((yield* makeIdempotencyStore(storeOver(kv)).claim(claim))._tag).toBe("InProgress");
      }),
    ));
});
