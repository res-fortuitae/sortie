/** One session's durable state and its single alarm. */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type { DurableStore, StoreError } from "./DurableStore.ts";

export class SessionStore extends Context.Service<
  SessionStore,
  DurableStore & {
    /** Epoch ms the engine is woken at; `null` disarms it. Replaces the previous alarm. */
    readonly setAlarm: (at: number | null) => Effect.Effect<void, StoreError>;
    readonly getAlarm: Effect.Effect<Option.Option<number>, StoreError>;
  }
>()("@sortie/core/SessionStore") {}
