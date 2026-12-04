import { SandboxUnavailable } from "@sortie/core";
import * as Effect from "effect/Effect";

const PROVIDER_TIMEOUT = "60 seconds";

/** A provider call that cannot hold its lane for ever. */
export const bounded = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
  Effect.timeoutOrElse(effect, {
    duration: PROVIDER_TIMEOUT,
    orElse: () => Effect.fail(new SandboxUnavailable({ operation, message: "timed out" })),
  });
