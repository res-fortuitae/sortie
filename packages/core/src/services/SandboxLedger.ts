/** Which session owns which VM, and which deletions are still being confirmed. */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SessionKey } from "../SessionKey.ts";
import type { StoreError } from "./DurableStore.ts";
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
