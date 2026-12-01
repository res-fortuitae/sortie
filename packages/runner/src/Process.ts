/**
 * Child processes wrapped in Effect (node:child_process, works on Node and Bun).
 *
 * Each child leads its own process group. Interrupting the effect SIGKILLs
 * the whole group (so `sh -c` pipelines and their descendants go too) and
 * waits for the direct child to be reaped before the interruption completes —
 * no child outlives its effect, and none is left unreaped. (Orphans of the
 * group are reaped by tini, see `runnerStartCommand` in `Sandbox.ts`.)
 */
import { spawn } from "node:child_process";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class ProcessError extends Data.TaggedError("ProcessError")<{
  readonly command: string;
  readonly message: string;
  readonly exitCode?: number;
  readonly stderr?: string;
}> {}

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Shown in errors instead of the real argv (use it to hide secrets). */
  readonly display?: string;
  /** Cap on captured stdout/stderr each (bytes, keeps the tail). */
  readonly maxOutput?: number;
}

const DEFAULT_MAX_OUTPUT = 1024 * 1024;

const appendCapped = (current: string, chunk: string, max: number) => {
  const next = current + chunk;
  return next.length > max ? next.slice(next.length - max) : next;
};

/** How long an interruption waits for a killed child to be reaped. */
const KILL_WAIT = Duration.seconds(5);

type Child = ReturnType<typeof spawn>;

const hasExited = (child: Child) => child.exitCode !== null || child.signalCode !== null;

/** SIGKILL the child's process group (falls back to the child alone). */
const killGroup = (child: Child) => {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // No group (already gone, or not a group leader): kill the child.
    }
  }
  child.kill("SIGKILL");
};

/** Kill the child (and its group) and wait until it has exited. */
const terminate = (child: Child): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (hasExited(child)) {
      resume(Effect.void);
      return;
    }
    child.once("exit", () => resume(Effect.void));
    killGroup(child);
  }).pipe(Effect.timeoutOption(KILL_WAIT), Effect.asVoid);

/** Run a command to completion. Never fails on a non-zero exit (check `exitCode`). */
export const run = (
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
): Effect.Effect<ProcessResult, ProcessError> =>
  Effect.callback<ProcessResult, ProcessError>((resume) => {
    const display = options.display ?? [command, ...args].join(" ");
    const max = options.maxOutput ?? DEFAULT_MAX_OUTPUT;
    let stdout = "";
    let stderr = "";
    let child: Child;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ["ignore", "pipe", "pipe"],
        // Own process group, so an interruption can kill all of it.
        detached: true,
      });
    } catch (cause) {
      resume(Effect.fail(new ProcessError({ command: display, message: String(cause) })));
      return;
    }
    child.stdout?.setEncoding("utf8").on("data", (d: string) => {
      stdout = appendCapped(stdout, d, max);
    });
    child.stderr?.setEncoding("utf8").on("data", (d: string) => {
      stderr = appendCapped(stderr, d, max);
    });
    child.on("error", (cause) =>
      resume(Effect.fail(new ProcessError({ command: display, message: cause.message }))),
    );
    child.on("close", (code, signal) =>
      resume(Effect.succeed({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr })),
    );
    return terminate(child);
  });

/** Like {@link run} but fails with `ProcessError` on a non-zero exit. */
export const runChecked = (
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
): Effect.Effect<ProcessResult, ProcessError> =>
  run(command, args, options).pipe(
    Effect.flatMap((result) =>
      result.exitCode === 0
        ? Effect.succeed(result)
        : Effect.fail(
            new ProcessError({
              command: options.display ?? [command, ...args].join(" "),
              message: `exited with ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim()}`,
              exitCode: result.exitCode,
              stderr: result.stderr,
            }),
          ),
    ),
  );

/** Run a shell command line (`sh -c`), stdout+stderr combined into `stdout`. */
export const shell = (
  commandLine: string,
  options: RunOptions = {},
): Effect.Effect<ProcessResult, ProcessError> =>
  run("sh", ["-c", `exec 2>&1\n${commandLine}`], { display: commandLine, ...options });
