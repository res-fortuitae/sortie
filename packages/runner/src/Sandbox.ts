/**
 * How the runner is laid out in, and started inside, a Boat sandbox.
 *
 * Pure strings and constants only: the control plane imports this to start
 * the runner, so it must stay free of Node built-ins and of the runner
 * program itself.
 *
 * A sandbox starts from an environment's `Boat.Snapshot` (see
 * `@sortie/environments`), built in two layers:
 *
 * 1. tooling — {@link agentToolingCommands} plus the environment's own
 *    setup: git, tini, Node ≥ 22 and the Claude Agent SDK in
 *    {@link AGENT_SDK_DIR};
 * 2. runner — the bundled runner program written to {@link RUNNER_ENTRY}
 *    (next to the SDK, so `@anthropic-ai/claude-agent-sdk` resolves from
 *    `AGENT_SDK_DIR/node_modules`).
 *
 * The SessionDO then starts {@link runnerStartCommand} as a background
 * command and reaches its HTTP server through Boat's hosted port
 * {@link RUNNER_PORT}.
 */

/** Boat's sandbox user's home; Boat's file API reaches only this and /tmp. */
const SANDBOX_HOME = "/home/user";

/** Everything sortie installs in the sandbox lives here. */
export const SORTIE_DIR = `${SANDBOX_HOME}/.sortie`;

/** Where the Claude Agent SDK (and its native binary) is installed. */
const AGENT_SDK_DIR = `${SORTIE_DIR}/app`;

/** The bundled runner program, next to the SDK's `node_modules`. */
export const RUNNER_ENTRY = `${AGENT_SDK_DIR}/runner.mjs`;

/** The port the runner's HTTP server listens on inside the sandbox. */
export const RUNNER_PORT = 8080;

/** Ubuntu's `tini` package. */
const TINI_PATH = "/usr/bin/tini";

const CLAUDE_AGENT_SDK_VERSION = "0.3.326";

/** Boat machine sizes (vCPU / RAM): small 2/4 GB, default 4/8 GB, large 8/16 GB, xlarge 16/32 GB. */
export type SandboxType = "small" | "default" | "large" | "xlarge";

/** Where the runner writes agents' plugin directories, outside every repository. */
export const AGENT_PLUGINS_DIR = `${SORTIE_DIR}/agents`;

/** The agent process's own Claude config, so no baked-in login or settings is ever used. */
export const CLAUDE_CONFIG_DIR = `${SORTIE_DIR}/claude`;

const APT = "sudo env DEBIAN_FRONTEND=noninteractive apt-get";

// Namespace and mount flags from the pinned CLI's Linux Bash sandbox.
const BUBBLEWRAP_ARGS = [
  "--new-session", "--die-with-parent", "--ro-bind", "/", "/", "--bind", "/tmp", "/tmp",
  "--dev", "/dev", "--unshare-pid", "--unshare-user", "--cap-drop", "ALL",
  "--proc", "/proc", "--disable-userns", "--", "/bin/true",
] as const;

export const ISOLATION_CHECK = `command -v socat >/dev/null && /usr/bin/bwrap ${BUBBLEWRAP_ARGS.join(" ")}`;
export const ISOLATION_MESSAGE =
  "Claude Bash isolation requires bubblewrap, socat and an unprivileged user namespace. Check the VM's AppArmor and user namespace settings.";

/** A VM is ready seconds before all of its snapshot's `/usr` and `/etc`, or its AppArmor profiles, are in place. */
export const ISOLATION_PREFLIGHT = [
  `if ${ISOLATION_CHECK}; then exit 0; fi`,
  "if [ -f /etc/apparmor.d/sortie-bwrap ]; then sudo -n apparmor_parser -r /etc/apparmor.d/sortie-bwrap || exit 1; fi",
  ISOLATION_CHECK,
].join("\n");

export const VERIFY_ISOLATION = [
  `if ${ISOLATION_CHECK}; then exit 0; fi`,
  'if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] && command -v apparmor_parser >/dev/null && systemctl is-enabled --quiet apparmor; then',
  "  printf '%s\\n' 'abi <abi/4.0>,' 'include <tunables/global>' 'profile sortie-bwrap /usr/bin/bwrap flags=(unconfined) { userns, }' | sudo tee /etc/apparmor.d/sortie-bwrap >/dev/null",
  "  if sudo apparmor_parser -r /etc/apparmor.d/sortie-bwrap && " + ISOLATION_CHECK + "; then exit 0; fi",
  "fi",
  `echo '${ISOLATION_MESSAGE}' >&2`,
  "exit 1",
].join("\n");

/**
 * Setup commands for the tooling snapshot, run in order on a fresh Boat
 * sandbox (Ubuntu, user `user` with sudo). Each is one Boat command (≤ 10
 * minutes; a non-zero exit fails the deploy).
 */
export const agentToolingCommands = (sdkVersion: string = CLAUDE_AGENT_SDK_VERSION): ReadonlyArray<string> => [
  `${APT} update -q && ${APT} install -y -q git tini ca-certificates curl bubblewrap socat && ${TINI_PATH} --version && git --version`,
  // Boat's image ships Node; install Node 24 only when it is missing or older than 22.
  [
    `major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)`,
    `if [ "$major" -lt 22 ]; then curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && ${APT} install -y -q nodejs; fi`,
    "node --version && npm --version",
  ].join("; "),
  VERIFY_ISOLATION,
  `mkdir -p ${AGENT_SDK_DIR} && cd ${AGENT_SDK_DIR} && npm init -y >/dev/null && npm install --no-audit --no-fund @anthropic-ai/claude-agent-sdk@${sdkVersion}`,
];

/** Waits for what the runner needs of `/usr`; fails when it does not come. */
export const awaitTooling = (programs: ReadonlyArray<string> = [TINI_PATH, "node", "git"]): string =>
  `n=0; until ${programs.map((program) => `command -v ${program} >/dev/null`).join(" && ")}; do n=$((n+1)); [ "$n" -lt 60 ] || exit 1; sleep 1; done`;

/**
 * The background command that runs the runner. tini (`-s` child subreaper,
 * `-g` signal the whole group) adopts and reaps every orphan the agent's
 * tools leave behind — Node never `wait()`s for grandchildren.
 */
export const runnerStartCommand = (): string => `exec bash -lc 'exec ${TINI_PATH} -s -g -- node ${RUNNER_ENTRY}'`;

/** Explicit runner overrides. A login shell supplies Boat credentials for Boat-auth agents. */
export const runnerEnv = (port: number = RUNNER_PORT): Readonly<Record<string, string>> => ({
  GIT_TERMINAL_PROMPT: "0",
  PORT: String(port),
});
