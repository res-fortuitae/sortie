/**
 * Helpers to declare an environment's MicroVM image running the runner.
 *
 * Usage (one file per environment — the bundled program is the module's
 * default export, so the file must `export default X.make(...)`):
 *
 * ```ts
 * export class MyVm extends AWS.Lambda.MicrovmImage<MyVm>()("MyVm") {}
 * export const MyBuildRole = AWS.IAM.Role("MyVmBuildRole");
 * await ensureSubreaper(); // first statement: PID 1 re-execs under tini
 * export default MyVm.make(
 *   MyBuildRole.pipe(Effect.map((buildRole) => agentImageProps({ main: import.meta.filename, buildRole }))),
 *   makeRunnerProgram(),
 * );
 * ```
 */
import type * as AWS from "@alchemy.run/aws";
import { tiniDockerfile } from "./Subreaper.ts";

/** The AWS-managed MicroVM base (alchemy dev rewrites it to amazonlinux:2023). */
export const MICROVM_BASE_IMAGE = "public.ecr.aws/lambda/microvms:al2023-minimal";

export const CLAUDE_AGENT_SDK_VERSION = "0.3.326";

/** Where the SDK (and its native binary) is installed inside the image. */
export const AGENT_SDK_DIR = "/app";

export const RUNNER_SYSTEM_PROMPT_APPEND = `
You are running unattended inside an isolated MicroVM on behalf of a teammate who delegated a task to you.
- The repository is already checked out on the session branch. Work on that branch; do not switch, create, rebase or reset branches.
- Keep changes focused on the task. Prefer small, reviewable commits with clear messages if you commit; uncommitted changes are committed for you.
- Do NOT run \`git push\` and do not open pull requests — the runner commits, pushes and opens the pull request after each turn.
- Never print, store or commit credentials or environment variables.
- Run the project's tests/linters when they exist and are fast, and fix what you broke.
- When you are done, reply with a short summary of what you changed, how you verified it, and anything left for a human to decide.
`.trim();

/**
 * Dockerfile lines that install the agent tooling: git, Node 24 + npm, and
 * the Claude Agent SDK (with its native platform binary) in `/app`. They run
 * before alchemy's generated `COPY *.mjs /app/`, so the bundled runner
 * resolves `@anthropic-ai/claude-agent-sdk` from `/app/node_modules`, and the
 * layer is cached across runner code edits. Also installs a pinned,
 * checksum-verified static `tini` that the runner re-execs itself under
 * (see `Subreaper.ts`) so orphaned grandchildren are reaped.
 */
export const agentToolingDockerfile = (sdkVersion: string = CLAUDE_AGENT_SDK_VERSION): string =>
  [
    "# --- @sortie/runner: agent tooling ---",
    "RUN dnf install -y git nodejs24 nodejs24-npm tar gzip && dnf clean all \\",
    '  && (command -v node >/dev/null 2>&1 || ln -sf "$(ls /usr/bin/node-24 /usr/bin/node24 2>/dev/null | head -n1)" /usr/local/bin/node) \\',
    '  && (command -v npm >/dev/null 2>&1 || ln -sf "$(ls /usr/bin/npm-24 /usr/bin/npm24 2>/dev/null | head -n1)" /usr/local/bin/npm) \\',
    "  && node --version && npm --version && git --version",
    tiniDockerfile(),
    `RUN mkdir -p ${AGENT_SDK_DIR} && cd ${AGENT_SDK_DIR} && npm init -y >/dev/null && npm install --no-audit --no-fund @anthropic-ai/claude-agent-sdk@${sdkVersion}`,
  ].join("\n");

/** The base Dockerfile handed to alchemy (it appends runtime + bundle + ENTRYPOINT). */
export const agentDockerfile = (userDockerfile?: string, sdkVersion?: string): string =>
  [(userDockerfile?.trim() || `FROM ${MICROVM_BASE_IMAGE}`), "", agentToolingDockerfile(sdkVersion), ""].join("\n");

/** Environment baked into every agent image. */
export const AGENT_IMAGE_ENV: Readonly<Record<string, string>> = {
  // The claude binary refuses bypassPermissions as root unless this is set.
  IS_SANDBOX: "1",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  GIT_TERMINAL_PROMPT: "0",
  NODE_ENV: "production",
};

export interface AgentImageOptions {
  /** The image module itself — pass `import.meta.filename`. */
  readonly main: string;
  /** Base Dockerfile text (must start with `FROM`); defaults to the MicroVM base. */
  readonly dockerfile?: string;
  /** Layer on an existing MicroVM image/snapshot (ARN or another image). */
  readonly baseImage?: string | AWS.Lambda.MicrovmImage;
  readonly baseImageVersion?: string;
  /** @default 2048 */
  readonly memoryMiB?: number;
  /** A bare `AWS.IAM.Role` — the image grants it the build permissions. */
  readonly buildRole: AWS.IAM.Role;
  readonly env?: Readonly<Record<string, string>>;
  readonly description?: string;
  /** Extra modules to keep external (must then be installed by the Dockerfile). */
  readonly external?: ReadonlyArray<string>;
  /** @default "0.3.326" */
  readonly sdkVersion?: string;
}

/**
 * Modules never bundled: the SDK (loaded from `/app/node_modules`, see
 * below) and optional dev-only imports that are never reached at runtime —
 * `react-devtools-core` (ink's devtools hook, pulled in via
 * `@alchemy.run/aws`), which would otherwise make the bundler warn that it
 * cannot be resolved.
 */
export const AGENT_IMAGE_EXTERNALS: ReadonlyArray<string> = [
  // The SDK spawns a native binary resolved relative to its own module, so it
  // must be loaded from /app/node_modules, never bundled.
  "@anthropic-ai/claude-agent-sdk",
  "@anthropic-ai/claude-agent-sdk/*",
  "react-devtools-core",
];

/** `MicrovmImage` props for an image whose program is `makeRunnerProgram()`. */
export const agentImageProps = (options: AgentImageOptions): AWS.Lambda.MicrovmImageProps => ({
  main: options.main,
  runtime: "node",
  buildRole: options.buildRole,
  dockerfile: agentDockerfile(options.dockerfile, options.sdkVersion),
  external: [...AGENT_IMAGE_EXTERNALS, ...(options.external ?? [])],
  // Repeated as `build.input.external`: alchemy's dev file watcher bundles the
  // image module with ONLY these (it ignores `external`), so without them the
  // watch build warns about react-devtools-core and bundles the SDK.
  build: { input: { external: [...AGENT_IMAGE_EXTERNALS, ...(options.external ?? [])] } },
  cpuConfigurations: [{ architecture: "ARM_64" }],
  resources: [{ minimumMemoryInMiB: options.memoryMiB ?? 2048 }],
  env: { ...AGENT_IMAGE_ENV, ...options.env },
  ...(options.baseImage !== undefined ? { baseImage: options.baseImage } : {}),
  ...(options.baseImageVersion !== undefined ? { baseImageVersion: options.baseImageVersion } : {}),
  ...(options.description !== undefined ? { description: options.description } : {}),
});
