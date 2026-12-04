/** Which Slack threads belong to a session. */
import type { IntegrationError, SessionRef } from "@sortie/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

export interface SlackThread {
  /** `ts` of the message that started the session. */
  readonly startedBy: string;
}

/**
 * A thread reply reaches the app for every thread of every channel it is in,
 * so the edge has to know which threads are sessions before it queues anything.
 */
export class SlackThreads extends Context.Service<
  SlackThreads,
  {
    /**
     * A thread whose session exists, or was accepted at the edge and not (yet)
     * refused: replies sent before the session exists already match.
     */
    readonly find: (ref: SessionRef) => Effect.Effect<Option.Option<SlackThread>, IntegrationError>;
  }
>()("@sortie/integration-slack/SlackThreads") {}
