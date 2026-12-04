/** Slots and the sandbox ledger over any `DurableStore`. */
import {
  DurableStore,
  LedgerEntry,
  NoSessionSlot,
  SandboxDeletion,
  type SandboxLedger,
  type SessionSlots,
} from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const { put, remove, storeFamily, storeKey } = DurableStore;

/** A holder this old died without releasing; longer than any session may hold a slot. */
export const SLOT_STALE_MS = 6 * 60 * 60 * 1000;

const Holders = Schema.Record(Schema.String, Schema.Int);
const SLOTS = storeKey("slots", Holders);

/** Pure: grant a slot, dropping stale holders. `null`: none is free. */
export const takeSlot = (
  holders: typeof Holders.Type,
  sessionKey: string,
  max: number,
  now: number,
): typeof Holders.Type | null => {
  const live = Object.fromEntries(Object.entries(holders).filter(([, at]) => now - at < SLOT_STALE_MS));
  return sessionKey in live || Object.keys(live).length < max ? { ...live, [sessionKey]: live[sessionKey] ?? now } : null;
};

export const makeSessionSlots = (store: DurableStore.DurableStore, max: number): SessionSlots["Service"] => ({
  acquire: (sessionKey) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const granted = yield* store.modify(SLOTS, (current) => {
        const next = takeSlot(Option.getOrElse(current, () => ({})), sessionKey, max, now);
        return [next !== null, Option.fromNullishOr(next)];
      });
      if (!granted) return yield* new NoSessionSlot({ max });
    }),
  release: (sessionKey) =>
    store.modify(SLOTS, (current) => [
      undefined,
      Option.map(current, (holders) =>
        Object.fromEntries(Object.entries(holders).filter(([holder]) => holder !== sessionKey)),
      ),
    ]),
});

const ENTRIES = storeFamily("vm:", LedgerEntry);
const DELETIONS = storeFamily("deletion:", SandboxDeletion);

export const makeSandboxLedger = (store: DurableStore.DurableStore): SandboxLedger["Service"] => ({
  register: (entry) => store.write([put(ENTRIES.key(entry.sessionKey), entry)]),
  deleting: (sessionKey, deletion) =>
    Effect.gen(function* () {
      const entry = yield* store.get(ENTRIES.key(sessionKey));
      const owns = Option.isSome(entry) && entry.value.sandboxId === deletion.sandboxId;
      yield* store.write([
        put(DELETIONS.key(deletion.sandboxId), deletion),
        ...(owns ? [remove(ENTRIES.key(sessionKey))] : []),
      ]);
    }),
  confirmed: (sandboxId) => store.write([remove(DELETIONS.key(sandboxId))]),
  entries: store.list(ENTRIES).pipe(Effect.map((all) => all.map((entry) => entry.value))),
  deletions: store.list(DELETIONS).pipe(Effect.map((all) => all.map((entry) => entry.value))),
});
