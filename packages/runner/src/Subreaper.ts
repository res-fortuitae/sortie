/**
 * Zombie reaping inside the MicroVM.
 *
 * Alchemy appends `ENTRYPOINT ["node", "/app/index.mjs"]` after our
 * Dockerfile, so the runner is PID 1 — and Node never `wait()`s for
 * orphaned grandchildren (git, bash, … left behind by Claude Code), which
 * then pile up as zombies. The image installs a static `tini`
 * ({@link tiniDockerfile}); at boot, before alchemy's bootstrap starts the
 * HTTP server, {@link ensureSubreaper} re-executes this same Node program as
 * `tini -s -g -- node …`. tini becomes a child subreaper: every orphan in
 * the tree reparents to it and is reaped. The original PID-1 Node only
 * forwards signals and exits with the child's code; it never serves HTTP.
 *
 * Call it at the very top of an environment image module (the bundle
 * entry), BEFORE anything else runs:
 *
 * ```ts
 * await ensureSubreaper();
 * ```
 *
 * The generated entry is `import entrypoint from "<image module>"; await
 * bootstrap(entrypoint, …)`, so a pending top-level await in the image
 * module holds back `bootstrap` (and with it the server) for good.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants } from "node:os";

export const TINI_VERSION = "v0.19.0";
export const TINI_URL = `https://github.com/krallin/tini/releases/download/${TINI_VERSION}/tini-static-arm64`;
/** From the release's `tini-static-arm64.sha256sum`. */
export const TINI_SHA256 = "eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9";
export const TINI_PATH = "/usr/local/bin/tini";
/** Set on the re-executed child so it never re-executes again. */
export const UNDER_TINI_ENV = "SORTIE_UNDER_TINI";

/** Dockerfile lines that install the pinned, checksum-verified static tini. */
export const tiniDockerfile = (): string =>
  [
    `RUN curl -fsSL -o ${TINI_PATH} ${TINI_URL} \\`,
    `  && echo "${TINI_SHA256}  ${TINI_PATH}" | sha256sum -c - \\`,
    `  && chmod 0755 ${TINI_PATH} && ${TINI_PATH} --version`,
  ].join("\n");

export interface SubreaperInput {
  readonly pid: number;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly tiniExists: boolean;
  readonly execPath: string;
  readonly execArgv: ReadonlyArray<string>;
  /** `process.argv` (`[execPath, script, ...args]`). */
  readonly argv: ReadonlyArray<string>;
}

export type SubreaperDecision =
  | { readonly action: "continue"; readonly reason: "not-pid-1" | "already-under-tini" | "no-tini" }
  | {
      readonly action: "reexec";
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly env: Readonly<Record<string, string | undefined>>;
    };

/** Pure: should this process re-exec itself under tini? */
export const subreaperDecision = (input: SubreaperInput): SubreaperDecision => {
  if (input.env[UNDER_TINI_ENV] !== undefined) return { action: "continue", reason: "already-under-tini" };
  if (input.pid !== 1) return { action: "continue", reason: "not-pid-1" };
  if (!input.tiniExists) return { action: "continue", reason: "no-tini" };
  return {
    action: "reexec",
    command: TINI_PATH,
    // -s: child subreaper (tini is not PID 1); -g: signal the whole group.
    args: ["-s", "-g", "--", input.execPath, ...input.execArgv, ...input.argv.slice(1)],
    env: { ...input.env, [UNDER_TINI_ENV]: "1" },
  };
};

const FORWARDED_SIGNALS: ReadonlyArray<NodeJS.Signals> = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT", "SIGUSR1", "SIGUSR2"];

/**
 * Resolves immediately unless this process is PID 1 with tini available;
 * then it re-executes under tini and NEVER resolves (the process exits with
 * the child's status), so nothing after the `await` runs in PID 1.
 */
export const ensureSubreaper = (): Promise<void> => {
  const decision = subreaperDecision({
    pid: process.pid,
    env: process.env,
    tiniExists: existsSync(TINI_PATH),
    execPath: process.execPath,
    execArgv: process.execArgv,
    argv: process.argv,
  });
  if (decision.action === "continue") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const child = spawn(decision.command, [...decision.args], { stdio: "inherit", env: decision.env });
    const forward = (signal: NodeJS.Signals) => () => {
      child.kill(signal);
    };
    const handlers = FORWARDED_SIGNALS.map((signal) => [signal, forward(signal)] as const);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    child.once("error", (error) => {
      // tini could not start: serve from PID 1 rather than not at all.
      for (const [signal, handler] of handlers) process.off(signal, handler);
      console.error(`[sortie] could not start ${decision.command} (${error.message}); running without a subreaper`);
      resolve();
    });
    child.once("exit", (code, signal) => {
      process.exit(code ?? 128 + (signal ? constants.signals[signal] : 1));
    });
  });
};
