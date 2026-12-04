/** Concurrency: all VMs drain one Claude subscription. */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SessionKey } from "../SessionKey.ts";
import type { StoreError } from "./DurableStore.ts";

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
