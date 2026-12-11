/**
 * Child processes run to completion. Interruption terminates the whole
 * process group (SIGTERM, then SIGKILL) before it completes.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class ProcessError extends Schema.TaggedError<ProcessError>()("ProcessError", {
  command: Schema.String,
  message: Schema.String,
}) {}

export interface RunOptions {
  readonly cwd: string;
  /** The child's environment: added to the runner's, or all of it with `extendEnv: false`. */
  readonly env?: Readonly<Record<string, string | Redacted.Redacted<string>>>;
  readonly extendEnv?: boolean;
  /** Keep at most this many characters (the tail) of each output. */
  readonly maxOutput?: number;
  /** Interleave stderr into stdout. */
  readonly combineOutput?: boolean;
}

export class Processes extends Context.Service<
  Processes,
  {
    /** A non-zero exit is a result, not an error. */
    readonly run: (
      command: string,
      args: ReadonlyArray<string>,
      options: RunOptions,
    ) => Effect.Effect<ProcessResult, ProcessError>;
  }
>()("@sortie/runner/Processes") {}

const DEFAULT_MAX_OUTPUT = 1024 * 1024;
/** Reported when a signal ended the process. */
const SIGNALLED = 128;

const collect = <E>(stream: Stream.Stream<Uint8Array, E>, max: number) =>
  stream.pipe(
    Stream.decodeText,
    Stream.runFold(
      () => "",
      (text, chunk) => (text + chunk).slice(-max),
    ),
  );

export const layerProcesses: Layer.Layer<Processes, never, ChildProcessSpawner> = Layer.effect(
  Processes,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner;
    return Processes.of({
      run: (command, args, options) =>
        Effect.gen(function* () {
          const max = options.maxOutput ?? DEFAULT_MAX_OUTPUT;
          const child = yield* spawner.spawn(
            ChildProcess.make(command, args, {
              cwd: options.cwd,
              env: { ...options.env },
              extendEnv: options.extendEnv ?? true,
              stdin: "ignore",
              forceKillAfter: "2 seconds",
            }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              collect(options.combineOutput ? child.all : child.stdout, max),
              options.combineOutput ? Effect.succeed("") : collect(child.stderr, max),
              child.exitCode.pipe(
                Effect.map(Number),
                Effect.catch(() => Effect.succeed(SIGNALLED)),
              ),
            ],
            { concurrency: "unbounded" },
          );
          return { exitCode, stdout, stderr };
        }).pipe(
          Effect.scoped,
          Effect.mapError((error) => new ProcessError({ command, message: error.message })),
        ),
    });
  }),
);

/** Run a shell command line, stdout and stderr combined. */
export const shell = (
  commandLine: string,
  options: Pick<RunOptions, "cwd" | "env" | "extendEnv">,
): Effect.Effect<ProcessResult, ProcessError, Processes> =>
  Processes.pipe(
    Effect.flatMap((processes) => processes.run("sh", ["-c", commandLine], { ...options, combineOutput: true })),
  );
