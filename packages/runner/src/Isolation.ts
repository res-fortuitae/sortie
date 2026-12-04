import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { Host } from "./Host.ts";
import { Processes } from "./Processes.ts";
import { ISOLATION_MESSAGE, ISOLATION_PREFLIGHT } from "./Sandbox.ts";

export class IsolationUnavailable extends Schema.TaggedError<IsolationUnavailable>()("IsolationUnavailable", {
  message: Schema.String,
}) {}

export class Isolation extends Context.Service<
  Isolation,
  { readonly check: Effect.Effect<void, IsolationUnavailable> }
>()("@sortie/runner/Isolation") {}

const RETRY_EVERY = "2 seconds";
const RETRIES = 15;

export const layerIsolation = Layer.effect(
  Isolation,
  Effect.gen(function* () {
    const processes = yield* Processes;
    const host = yield* Host;
    const unavailable = () => new IsolationUnavailable({ message: ISOLATION_MESSAGE });
    const check = processes.run("/bin/sh", ["-c", ISOLATION_PREFLIGHT], {
      cwd: "/tmp",
      extendEnv: false,
      env: host.env,
      maxOutput: 1024,
    }).pipe(
      Effect.mapError(unavailable),
      Effect.flatMap(({ exitCode }) => exitCode === 0 ? Effect.void : Effect.fail(unavailable())),
      Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(unavailable()) }),
      Effect.retry({ schedule: Schedule.spaced(RETRY_EVERY), times: RETRIES }),
    );
    return Isolation.of({ check });
  }),
);
