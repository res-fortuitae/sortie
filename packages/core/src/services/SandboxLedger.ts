/** Which session owns which VM, and which deletions are still being confirmed. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SessionKey } from "../SessionKey.ts";
import { type DurableStore, put, remove, storeFamily, type StoreError } from "./DurableStore.ts";
import { SandboxDeletion, SandboxId } from "./SandboxProvider.ts";

export const LedgerEntry = Schema.Struct({
  sessionKey: SessionKey,
  sandboxId: SandboxId,
  environmentId: Schema.String,
  /** Epoch ms after which the VM is overdue. */
  deadline: Schema.Int,
});
export type LedgerEntry = typeof LedgerEntry.Type;

export class SandboxLedger extends Context.Service<
  SandboxLedger,
  {
    readonly register: (entry: LedgerEntry) => Effect.Effect<void, StoreError>;
    /** Drops the VM and, until it is confirmed, remembers its deletion. */
    readonly deleting: (sessionKey: SessionKey, deletion: SandboxDeletion) => Effect.Effect<void, StoreError>;
    readonly confirmed: (sandboxId: SandboxId) => Effect.Effect<void, StoreError>;
    readonly entries: Effect.Effect<ReadonlyArray<LedgerEntry>, StoreError>;
    readonly deletions: Effect.Effect<ReadonlyArray<SandboxDeletion>, StoreError>;
  }
>()("@sortie/core/SandboxLedger") {}

const ENTRIES = storeFamily("vm:", LedgerEntry);
const DELETIONS = storeFamily("deletion:", SandboxDeletion);

export const makeSandboxLedger = (store: DurableStore): SandboxLedger["Service"] => ({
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
