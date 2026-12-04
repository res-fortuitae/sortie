/** What the platform calls by itself: both queues' consumers and the cron. */
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { abandon, consume, DEAD_LETTER_RETRIES, MAX_RETRIES, retryDelaySeconds } from "./Consumer.ts";
import { everyFewMinutes } from "./Cron.ts";

export const SWEEP_CRON = "*/5 * * * *";

type Needs =
  | Effect.Services<ReturnType<typeof consume>>
  | Effect.Services<ReturnType<typeof abandon>>
  | Effect.Services<typeof everyFewMinutes>;

export interface Subscribed {
  readonly events: Cloudflare.Queues.Queue;
  /** What could not be handed to its session. */
  readonly dead: Cloudflare.Queues.Queue;
  readonly services: Effect.Effect<Context.Context<Needs>>;
}

export const subscribe = ({ events, dead, services }: Subscribed) =>
  Effect.gen(function* () {
    const provided = <A, E>(effect: Effect.Effect<A, E, Needs>) =>
      Effect.flatMap(services, (context) => Effect.provide(effect, context));

    // One message per batch, so a retry never replays others.
    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      events,
      { batchSize: 1, maxRetries: MAX_RETRIES, deadLetterQueue: dead },
      (stream) =>
        Stream.runForEach(stream, (message) =>
          provided(consume(message.body)).pipe(
            // The first answer about a message counts, so this one's delay does.
            Effect.catchCause((cause) =>
              Effect.logWarning(`queue: attempt ${message.attempts} failed`, cause).pipe(
                Effect.andThen(Effect.sync(() => message.retry({ delaySeconds: retryDelaySeconds(message.attempts) }))),
              ),
            ),
          ),
        ),
    );
    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      dead,
      { batchSize: 1, maxRetries: DEAD_LETTER_RETRIES, retryDelay: "2 minutes" },
      (stream) => Stream.runForEach(stream, (message) => provided(abandon(message.body))),
    );
    yield* Cloudflare.Workers.cron(SWEEP_CRON, () => provided(everyFewMinutes));
  });
