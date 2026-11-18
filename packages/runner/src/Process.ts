/**
 * Child processes wrapped in Effect (node:child_process, works on Node and Bun).
 * Interrupting the effect kills the process.
 */
import { spawn } from "node:child_process";
import * as Data from "effect/Data";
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
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ["ignore", "pipe", "pipe"],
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
    return Effect.sync(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    });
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
