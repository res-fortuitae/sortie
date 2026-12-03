/** Concurrency: all VMs drain one Claude subscription. */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SessionKey } from "../SessionKey.ts";
import { type DurableStore, storeKey, type StoreError } from "./DurableStore.ts";

export class NoSessionSlot extends Schema.TaggedError<NoSessionSlot>()("NoSessionSlot", {
  max: Schema.Int,
}) {}

export class SessionSlots extends Context.Service<
  SessionSlots,
  {
    /** Idempotent: a session that holds a slot keeps it. */
    readonly acquire: (sessionKey: SessionKey) => Effect.Effect<void, NoSessionSlot | StoreError>;
    readonly release: (sessionKey: SessionKey) => Effect.Effect<void, StoreError>;
  }
>()("@sortie/core/SessionSlots") {}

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

export const makeSessionSlots = (store: DurableStore, max: number): SessionSlots["Service"] => ({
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
