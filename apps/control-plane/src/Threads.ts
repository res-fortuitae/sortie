/** Slack's view of which threads are sessions. */
import { IntegrationError, sessionKey } from "@sortie/core";
import { SlackThreads } from "@sortie/integration-slack";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { PendingStarts } from "./PendingStarts.ts";
import { Sessions } from "./Rpc.ts";

/** The edge's claim until the session exists; from then on the session itself. */
export const layerSlackThreads: Layer.Layer<SlackThreads, never, PendingStarts | Sessions> =
  Layer.effect(
    SlackThreads,
    Effect.gen(function* () {
      const sessions = yield* Sessions;
      const pending = yield* PendingStarts;
      return SlackThreads.of({
        find: (ref) =>
          Effect.gen(function* () {
            const key = sessionKey(ref);
            const claim = yield* pending.find(key);
            if (Option.isSome(claim)) return Option.some({ startedBy: claim.value.messageId ?? "" });
            const session = yield* sessions.get(key).status();
            return Option.map(Option.fromNullishOr(session), ({ meta }) => ({ startedBy: meta["messageTs"] ?? "" }));
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("slack: thread lookup failed", error).pipe(
                Effect.andThen(
                  Effect.fail(new IntegrationError({ integration: "slack", message: "thread lookup failed", retryable: true })),
                ),
              ),
            ),
          ),
      });
    }),
  );

/** For hosts that only deliver. */
export const layerNoSlackThreads: Layer.Layer<SlackThreads> = Layer.succeed(SlackThreads, {
  find: () => Effect.succeedNone,
});
