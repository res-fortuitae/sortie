/** Real work in flight: child processes and loopback requests, which `TestClock` knows nothing of. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export class Working extends Context.Service<
  Working,
  {
    /** Counts as in flight until it ends. */
    readonly during: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    readonly idle: Effect.Effect<boolean>;
  }
>()("test/Working") {}

export const layerWorking: Layer.Layer<Working> = Layer.effect(
  Working,
  Effect.gen(function* () {
    const inFlight = yield* Ref.make(0);
    return Working.of({
      during: (effect) =>
        Effect.acquireUseRelease(
          Ref.update(inFlight, (n) => n + 1),
          () => effect,
          () => Ref.update(inFlight, (n) => n - 1),
        ),
      idle: Ref.get(inFlight).pipe(Effect.map((n) => n === 0)),
    });
  }),
);
