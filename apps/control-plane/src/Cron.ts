/** What the cron does every few minutes. One part's failure is no other's. */
import { sweep } from "@sortie/session";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { BoatKey, boatKeyWarning } from "./BoatKey.ts";
import { EventSpool } from "./EventSpool.ts";
import { LlmUsage } from "./LlmUsage.ts";
import { PendingStarts } from "./PendingStarts.ts";

const part = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchCause((cause) => Effect.logError(`sweeper: ${name} failed`, Cause.pretty(cause))),
    Effect.asVoid,
  );

export const everyFewMinutes = Effect.gen(function* () {
  yield* part(
    "sandboxes",
    sweep.pipe(
      Effect.tap((report) =>
        Effect.logInfo(
          `sweeper: ${report.registered} registered, ${report.deleted.length} deleted, ${report.confirmed} confirmed`,
        ),
      ),
    ),
  );
  yield* part("pending starts", Effect.flatMap(PendingStarts, ({ expire }) => expire));
  yield* part("queued events", Effect.flatMap(EventSpool, ({ expire }) => expire));
  yield* part("llm usage", Effect.flatMap(LlmUsage, ({ expire }) => expire));
  const warning = boatKeyWarning((yield* BoatKey).expiresAt, yield* Clock.currentTimeMillis);
  if (warning !== null) yield* Effect.logWarning(warning);
});
