/** The session's control connection to its runner, seen from the engine. */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { ControlCommand } from "../Protocol.ts";

export interface CommandFrame {
  readonly seq: number;
  readonly command: ControlCommand;
}

export class RunnerChannel extends Context.Service<
  RunnerChannel,
  {
    /** False when no connected socket took it; the engine keeps unacknowledged frames and resends them. */
    readonly send: (frame: CommandFrame) => Effect.Effect<boolean>;
    /** Acknowledge every runner frame up to `seq`. */
    readonly ack: (seq: number) => Effect.Effect<void>;
    readonly connected: Effect.Effect<boolean>;
    readonly close: (reason: string) => Effect.Effect<void>;
  }
>()("@sortie/core/RunnerChannel") {}
