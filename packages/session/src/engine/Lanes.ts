/**
 * Everything slow, in three single-flight lanes: the sandbox, the pull
 * request, and the delivery of events. No lane holds the commit lock while it
 * waits, so nothing an integration or provider does can delay a runner's
 * acknowledgement.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { Timing } from "../Limits.ts";
import { Background } from "../services.ts";
import { DeliveryLane } from "./DeliveryLane.ts";
import { PullLane } from "./PullLane.ts";
import { SandboxLane } from "./SandboxLane.ts";
import { type Op, SessionCommit, Wake } from "./SessionCommit.ts";

export class Lanes extends Context.Service<
  Lanes,
  {
    /** Do all owed work and re-arm. Never fails. */
    readonly alarm: Effect.Effect<void>;
    /** Let `effect`'s commits start what they leave due, in the background. */
    readonly waking: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  }
>()("@sortie/session/Lanes") {}

export const layerLanes: Layer.Layer<
  Lanes,
  never,
  SessionCommit | Background | SandboxLane | PullLane | DeliveryLane
> = Layer.effect(
  Lanes,
  Effect.gen(function* () {
    const sessions = yield* SessionCommit;
    const background = yield* Background;
    const lanes = [
      { name: "sandbox", gate: yield* Semaphore.make(1), run: (yield* SandboxLane).run },
      { name: "pull request", gate: yield* Semaphore.make(1), run: (yield* PullLane).run },
      { name: "delivery", gate: yield* Semaphore.make(1), run: (yield* DeliveryLane).run },
    ] satisfies ReadonlyArray<{ name: string; gate: Semaphore.Semaphore; run: Op<void> }>;

    const waking = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.provideService(effect, Wake, Effect.suspend(() => background.run(Effect.asVoid(drive(false)))));

    /** Run every lane; `wait`: after one already running. True when all of them ended normally. */
    const drive = (wait: boolean): Effect.Effect<boolean> =>
      Effect.forEach(
        lanes,
        ({ name, gate, run }) => {
          const safe = waking(run).pipe(
            Effect.as(true),
            Effect.catchCause((cause) => Effect.logError(`session ${name} lane failed`, cause).pipe(Effect.as(false))),
          );
          return wait
            ? gate.withPermits(1)(safe)
            : gate.withPermitsIfAvailable(1)(safe).pipe(Effect.map(Option.getOrElse(() => true)));
        },
        { concurrency: "unbounded" },
      ).pipe(Effect.map((results) => results.every((ok) => ok)));

    const alarm = Effect.gen(function* () {
      const ok = yield* drive(true);
      const now = yield* Clock.currentTimeMillis;
      yield* sessions.rearm(ok ? now : now + Timing.crashRetryMs);
    }).pipe(
      // An alarm that fails is given up by the platform after a few retries: always re-arm.
      Effect.catchCause((cause) =>
        Effect.logError("session alarm failed", cause).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((now) => sessions.rearmBlind(now + Timing.crashRetryMs)),
          Effect.catchCause((again) => Effect.logError("session alarm could not be re-armed", again)),
        ),
      ),
    );

    return Lanes.of({ alarm, waking });
  }),
);
