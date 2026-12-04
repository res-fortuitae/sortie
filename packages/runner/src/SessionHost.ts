/** One runner process serves one session: accepts it, runs it, reports on it. */
import type { StartRequest } from "@sortie/core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { type Control, layerControl } from "./Control.ts";
import { reported, type SessionError, type SessionPhase, SessionProgress, session } from "./Session.ts";
import { layerSession } from "./SessionLayer.ts";
import { redactText, sessionSecrets, StartedSession } from "./StartedSession.ts";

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
  {
    readonly launch: (
      request: StartRequest,
      progress: SessionProgress["Service"],
    ) => Effect.Effect<void, SessionError>;
  }
>()("@sortie/runner/SessionLauncher") {}

type LauncherRequirements = Exclude<
  Effect.Services<typeof session> | Layer.Services<typeof layerSession> | Layer.Services<typeof layerControl>,
  Layer.Success<typeof layerSession> | Control | StartedSession | SessionProgress
>;

export const layerSessionLauncher: Layer.Layer<SessionLauncher, never, LauncherRequirements> = Layer.effect(
  SessionLauncher,
  Effect.gen(function* () {
    const context = yield* Effect.context<LauncherRequirements>();
    return SessionLauncher.of({
      // Over the control channel alone, so the failure of any other layer is reported, too.
      launch: (request, progress) =>
        reported(session.pipe(Effect.provide(layerSession))).pipe(
          Effect.provide(layerControl),
          Effect.provideService(StartedSession, request),
          Effect.provideService(SessionProgress, progress),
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
        const redact = redactText(sessionSecrets(request));
        yield* launcher.launch(request, progress).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              const finishedAt = yield* now;
              const state = Exit.isSuccess(exit) ? "finished" : "failed";
              yield* Ref.set(status, { state, sessionKey, startedAt, finishedAt });
            }),
          ),
          Effect.catchCause((cause) => Effect.logError(`the session ended in failure: ${redact(Cause.pretty(cause))}`)),
          // The host's scope, not the request's.
          Effect.forkIn(scope),
        );
      });

    return SessionHost.of({ status: Ref.get(status), start });
  }),
);
