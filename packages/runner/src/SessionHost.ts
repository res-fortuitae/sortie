/** One runner process serves one session: accepts it, runs it, reports on it. */
import type { StartRequest } from "@sortie/core";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { runSession, type SessionPhase, SessionProgress } from "./Session.ts";
import { layerSession } from "./SessionLayer.ts";

export type RunnerStatus =
  | { readonly state: "idle" }
  | {
      readonly state: "running";
      readonly sessionKey: string;
      readonly startedAt: string;
      readonly phase: SessionPhase;
    }
  | {
      readonly state: "finished" | "failed";
      readonly sessionKey: string;
      readonly startedAt: string;
      readonly finishedAt: string;
    };

export class AlreadyStarted extends Schema.TaggedError<AlreadyStarted>()("AlreadyStarted", {}) {}

/** Runs an accepted session to its end. */
export class SessionLauncher extends Context.Service<
  SessionLauncher,
  { readonly launch: (request: StartRequest) => Effect.Effect<void, unknown, SessionProgress> }
>()("@sortie/runner/SessionLauncher") {}

type LauncherRequirements = Exclude<
  Effect.Services<typeof runSession> | Layer.Services<ReturnType<typeof layerSession>>,
  Layer.Success<ReturnType<typeof layerSession>> | SessionProgress
>;

export const layerSessionLauncher: Layer.Layer<SessionLauncher, never, LauncherRequirements> = Layer.effect(
  SessionLauncher,
  Effect.gen(function* () {
    const context = yield* Effect.context<LauncherRequirements>();
    return SessionLauncher.of({
      launch: (request) =>
        runSession.pipe(
          Effect.provide(layerSession(request)),
          Effect.provide(context),
        ),
    });
  }),
);

export class SessionHost extends Context.Service<
  SessionHost,
  {
    readonly status: Effect.Effect<RunnerStatus>;
    /** Returns once accepted; the session outlives the caller. */
    readonly start: (request: StartRequest) => Effect.Effect<void, AlreadyStarted>;
  }
>()("@sortie/runner/SessionHost") {}

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export const layerSessionHost: Layer.Layer<SessionHost, never, SessionLauncher> = Layer.effect(
  SessionHost,
  Effect.gen(function* () {
    const launcher = yield* SessionLauncher;
    const scope = yield* Effect.scope;
    const status = yield* Ref.make<RunnerStatus>({ state: "idle" });

    const start = (request: StartRequest) =>
      Effect.gen(function* () {
        const { sessionKey } = request;
        const startedAt = yield* now;
        const accepted = yield* Ref.modify(status, (current): readonly [boolean, RunnerStatus] =>
          current.state === "idle"
            ? [true, { state: "running", sessionKey, startedAt, phase: "connecting" }]
            : [false, current],
        );
        if (!accepted) return yield* new AlreadyStarted();
        const progress = SessionProgress.of({
          set: (phase) =>
            Ref.update(status, (current) => (current.state === "running" ? { ...current, phase } : current)),
        });
        yield* launcher.launch(request).pipe(
          Effect.provideService(SessionProgress, progress),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              const finishedAt = yield* now;
              const state = Exit.isSuccess(exit) ? "finished" : "failed";
              yield* Ref.set(status, { state, sessionKey, startedAt, finishedAt });
            }),
          ),
          Effect.ignoreCause,
          // The host's scope, not the request's.
          Effect.forkIn(scope),
        );
      });

    return SessionHost.of({ status: Ref.get(status), start });
  }),
);
