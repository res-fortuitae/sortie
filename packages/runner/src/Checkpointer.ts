/** Pushes work in progress on a timer, so a lost VM loses little. */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { Publisher } from "./Publisher.ts";
import { StartedSession } from "./StartedSession.ts";

export class Checkpointer extends Context.Service<
  Checkpointer,
  {
    /** Runs until interrupted. */
    readonly run: Effect.Effect<void>;
  }
>()("@sortie/runner/Checkpointer") {}

export const layerCheckpointer: Layer.Layer<Checkpointer, never, StartedSession | Publisher> = Layer.effect(
  Checkpointer,
  Effect.gen(function* () {
    const session = yield* StartedSession;
    const publisher = yield* Publisher;
    if (session.checkpointSeconds === null) return Checkpointer.of({ run: Effect.never });
    const period = Duration.seconds(session.checkpointSeconds);
    return Checkpointer.of({
      run: Effect.sleep(period).pipe(
        Effect.andThen(publisher.checkpoint),
        Effect.repeat(Schedule.forever),
        Effect.asVoid,
      ),
    });
  }),
);
