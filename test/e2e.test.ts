/**
 * END-TO-END under `alchemy dev` (mirrors the alchemy repo's dev tests):
 * spawns the REAL CLI and drives the whole system:
 *
 *   - fake Linear / GitHub / Anthropic   → in this process (apps/fakes)
 *   - ControlPlane Worker + DOs + Queue  → local workerd (`alchemy dev`)
 *   - snapshots + session sandboxes      → Boat (boat.dev, real cloud)
 *   - sandbox → Worker                   → a public tunnel to localhost:1337
 *
 * Run: `bun run test:e2e` (= `E2E=1 bun test test/e2e.test.ts`). Skipped by a
 * plain `bun test`. Needs `BOAT_API_KEY` (and optionally `BOAT_ORG`), and
 * either `E2E_VM_PUBLIC_URL` (a public URL that reaches localhost:1337) or
 * `cloudflared` on PATH (a quick tunnel is started). Ports 1337 (Worker) and
 * 4101-4103 (fakes) must be free.
 *
 * The CLI runs with an ISOLATED environment: every AWS / Cloudflare / alchemy
 * variable is removed and HOME points at `<repo>/.e2e-home`, so the only
 * cloud it can reach is Boat, with the key given. Env: DEBUG=1 streams the
 * CLI output, NO_DESTROY=1 keeps the stage + sandboxes for inspection,
 * E2E_IDLE_SECONDS (default 90), E2E_MAX_SECONDS (default 130: the session
 * hard deadline, SESSION_MAX_SECONDS), E2E_KEEPALIVE_SECONDS (default 10:
 * SESSION_KEEPALIVE_SECONDS).
 *
 * Both limits are deployment-wide for the run. Idle stays below the deadline
 * so the idle step can fire; the deadline step is not affected by idle because
 * mid-turn only runner silence counts and the runner heartbeats every 20s.
 * Every other session's sandbox lives well under E2E_MAX_SECONDS.
 */
import * as Boat from "@distilled.cloud/boat-dev";
import { sessionKey, tenantKey } from "@sortie/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import {
  LONG_TURN_TRIGGER,
  sendLinearWebhook,
  startFakeAnthropic,
  startFakeGitHub,
  startFakeLinear,
  type FakeAnthropic,
  type FakeGitHub,
  type FakeLinear,
} from "../apps/fakes/src/index.ts";
import { signHttpRequest, verifyHttpRequest, type HttpCallbackBody } from "../packages/integration-http/src/index.ts";

const E2E = process.env["E2E"] === "1";
const root = path.resolve(import.meta.dirname, "..");
const alchemyBin = path.join(root, "node_modules", "alchemy", "bin", "alchemy.js");
const STACK = "Sortie";
const STAGE = "e2e";
const HOME = path.join(root, ".e2e-home");
const ENV_FILE = path.join(HOME, "e2e.env");
const IDLE_SECONDS = Number(process.env["E2E_IDLE_SECONDS"] ?? 90);
const MAX_SECONDS = Number(process.env["E2E_MAX_SECONDS"] ?? 130);
const KEEPALIVE_SECONDS = Number(process.env["E2E_KEEPALIVE_SECONDS"] ?? 10);
/** SessionModel vmLostAfterMs: an unreachable-but-RUNNING sandbox is lost only after min(2 min, 3/4 idle). */
const VM_LOST_MIN_OUTAGE_SECONDS = Math.min(120, IDLE_SECONDS * 0.75);
/** A sandbox created directly on Boat with this tiny auto-stop proves Boat enforces it. */
const CAPPED_VM_SECONDS = 60;
/** SessionModel HARD_CAP_GRACE_SECONDS: Boat autoStop = deadline + this. */
const HARD_CAP_GRACE_SECONDS = 120;
const SWEEP_CRON = "*/5 * * * *";
/** Sweeper.ts STARTUP_GRACE_MS: an unregistered sandbox younger than this is spared. */
const ORPHAN_GRACE_MS = 2 * 60 * 1000;
/** Where the runner lives in the sandbox (packages/runner/src/Sandbox.ts). */
const RUNNER_ENTRY = "/home/user/.sortie/app/runner.mjs";
const TINI = "/usr/bin/tini";

const SECRETS = {
  linearWebhook: "e2e-linear-webhook-secret",
  http: "e2e-http-integration-secret",
  workspaceKey: "sk-ant-api03-e2e-workspace-key-0000000000",
  personalKey: "sk-ant-api03-e2e-personal-key-00000000000",
};
const ORG = "org_fake";
const keyOf = (session: string) => sessionKey({ source: "linear", tenantId: ORG, externalSessionId: session });
const RUN = Date.now().toString(36);

// ── process / environment ────────────────────────────────────────────────

let proc: ChildProcess | undefined;
let tunnel: ChildProcess | undefined;
let output = "";
let linear: FakeLinear | undefined;
let github: FakeGitHub | undefined;
let anthropic: FakeAnthropic | undefined;
let worker = "";
/** The public origin sandboxes reach the Worker on (VM_PUBLIC_URL). */
let vmOrigin = "";
let orphanId: string | undefined;
let orphanCreatedAt = 0;
let cappedId: string | undefined;
let cappedCreatedAt = 0;

/** Environment for every `alchemy` invocation: Boat only, with the given key. */
const isolatedEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(AWS_|CLOUDFLARE_|CF_|ALCHEMY_)/.test(key)) continue;
    env[key] = value;
  }
  env["HOME"] = HOME;
  env["NO_COLOR"] = "1";
  return env;
};

/** A public URL for the local Worker: `E2E_VM_PUBLIC_URL`, or a cloudflared quick tunnel. */
const startTunnel = async (): Promise<string> => {
  const given = process.env["E2E_VM_PUBLIC_URL"];
  if (given) return given.replace(/\/$/, "");
  tunnel = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", "http://localhost:1337"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  const collect = (chunk: Buffer) => (log += chunk.toString());
  tunnel.stdout?.on("data", collect);
  tunnel.stderr?.on("data", collect);
  const until = Date.now() + 60_000;
  for (;;) {
    const url = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(log)?.[0];
    if (url) return url;
    if (tunnel.exitCode !== null || Date.now() > until) {
      throw new Error(`cloudflared did not start a tunnel (set E2E_VM_PUBLIC_URL instead):\n${log.slice(-2000)}`);
    }
    await Bun.sleep(250);
  }
};

const pemFromPkcs8 = (der: ArrayBuffer) => {
  const b64 = Buffer.from(der).toString("base64");
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`;
};

/** A self-contained env file pointing at the in-process fakes (throwaway GitHub App key). */
const writeEnvFile = async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pem = pemFromPkcs8(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const lines = [
    "ENCRYPTION_KEY=e2e-encryption-key",
    `VM_PUBLIC_URL=${vmOrigin}`,
    "LINEAR_CLIENT_ID=fake-linear-client",
    "LINEAR_CLIENT_SECRET=fake-linear-client-secret",
    `LINEAR_WEBHOOK_SECRET=${SECRETS.linearWebhook}`,
    "LINEAR_API_URL=http://localhost:4101",
    "LINEAR_AUTHORIZE_URL=http://localhost:4101/oauth/authorize",
    "GITHUB_APP_ID=12345",
    "GITHUB_APP_SLUG=sortie-agent",
    "GITHUB_CLIENT_ID=fake-github-client",
    "GITHUB_CLIENT_SECRET=fake-github-client-secret",
    "GITHUB_API_URL=http://localhost:4102",
    "GITHUB_WEB_URL=http://localhost:4102",
    "GITHUB_GIT_URL=http://localhost:4102",
    `GITHUB_APP_PRIVATE_KEY="${pem}"`,
    `HTTP_INTEGRATION_SECRET=${SECRETS.http}`,
    "ANTHROPIC_API_URL=http://localhost:4103",
    "AGENT_MODEL=claude-opus-5-5",
    `SESSION_IDLE_SECONDS=${IDLE_SECONDS}`,
    `SESSION_MAX_SECONDS=${MAX_SECONDS}`,
    `SESSION_KEEPALIVE_SECONDS=${KEEPALIVE_SECONDS}`,
  ];
  writeFileSync(ENV_FILE, `${lines.join("\n")}\n`, { mode: 0o600 });
};

const alchemy = (args: ReadonlyArray<string>, timeout = 300_000) =>
  spawnSync("bun", [alchemyBin, ...args, "--stage", STAGE, "--env-file", ENV_FILE, "--no-input"], {
    cwd: root,
    env: isolatedEnv(),
    stdio: "inherit",
    timeout,
  });

/** Run a distilled Boat call with the test's own key (BOAT_API_KEY / BOAT_ORG). */
const boat = <A, E>(effect: Effect.Effect<A, E, Boat.Credentials | HttpClient.HttpClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Layer.mergeAll(FetchHttpClient.layer, Boat.CredentialsFromEnv))));

/** Labels alchemy puts on every sandbox the stack's Worker creates in this stage. */
const STAGE_LABELS = [`alchemy.stack=${STACK}`, `alchemy.stage=${STAGE}`];

/** This stage's session sandboxes, with their Boat details. */
const stageSandboxes = (extra: ReadonlyArray<string> = []) =>
  boat(Stream.runCollect(Boat.listSandboxes.items({ label: [...STAGE_LABELS, ...extra] }))).then((all) => Array.from(all));

/** Ids of this stage's live session sandboxes (not deleted, not stopped for good). */
const vms = async (): Promise<ReadonlyArray<string>> =>
  (await stageSandboxes())
    .filter((sandbox) => !["error", "cancelled"].includes(sandbox.state))
    .map((sandbox) => sandbox.id);

/**
 * `PUT /sandboxes/{id}/network` (not in the pinned distilled SDK yet).
 * `deny`: the sandbox opens no connection; `open`: no limit.
 */
const setOutbound = async (sandboxId: string, mode: "deny" | "open") => {
  const base = process.env["BOAT_API_BASE_URL"] ?? process.env["BOAT_API_BASE"] ?? "https://boat.dev/api/v1";
  const org = process.env["BOAT_ORG"];
  const response = await fetch(`${base}/sandboxes/${sandboxId}/network`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${process.env["BOAT_API_KEY"]}`,
      "content-type": "application/json",
      ...(org ? { "x-boat-org": org } : {}),
    },
    body: JSON.stringify({ mode }),
  });
  if (!response.ok) throw new Error(`network ${mode} for ${sandboxId}: HTTP ${response.status} ${await response.text()}`);
};

const describeSandbox = (sandboxId: string) =>
  boat(Boat.getSandbox({ sandboxId })).then(
    (got) => got.sandbox,
    () => undefined,
  );

const deleteSandbox = (sandboxId: string) =>
  boat(Boat.deleteSandbox({ sandboxId, xAsciiConfirmDelete: sandboxId })).then(
    () => true,
    () => false,
  );

/** Session sandboxes are created at runtime, not as stack resources: delete this stage's leftovers. */
const removeStageSandboxes = async () => {
  for (const sandbox of await stageSandboxes().catch(() => [])) await deleteSandbox(sandbox.id);
};

const tail = () => `\n--- alchemy dev output (tail) ---\n${output.slice(-6000)}`;

const waitFor = async <T>(
  what: string,
  f: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 120_000,
  intervalMs = 1000,
): Promise<T> => {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await f();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.${tail()}`);
    await Bun.sleep(intervalMs);
  }
};

// ── fake inspection ──────────────────────────────────────────────────────

interface Activity {
  readonly sessionId: string;
  readonly content: { readonly type: string; readonly body?: string; readonly action?: string; readonly parameter?: string; readonly result?: string };
  readonly signal?: string;
}
interface Pull {
  readonly number: number;
  readonly owner: string;
  readonly repo: string;
  readonly head: string;
  readonly base: string;
  readonly html_url: string;
  readonly author: string;
  readonly title: string;
}
interface AnthropicRequest {
  readonly path: string;
  readonly apiKey?: string;
  readonly reply: string;
}

const getJson = async <T>(url: string): Promise<T> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return (await response.json()) as T;
};
const activities = (sessionId: string) =>
  getJson<ReadonlyArray<Activity>>(`${linear!.url}/__fake/activities?sessionId=${sessionId}`);
const responses = async (sessionId: string) => (await activities(sessionId)).filter((a) => a.content.type === "response");
const sessionUpdates = (sessionId: string) =>
  getJson<ReadonlyArray<{ readonly input: { readonly addedExternalUrls?: ReadonlyArray<{ url: string }> } }>>(
    `${linear!.url}/__fake/session-updates?sessionId=${sessionId}`,
  );
const pulls = () => getJson<ReadonlyArray<Pull>>(`${github!.url}/__fake/pulls`);
const refs = () => getJson<Record<string, string>>(`${github!.url}/__fake/refs/acme/sample`);
const anthropicRequests = () => getJson<ReadonlyArray<AnthropicRequest>>(`${anthropic!.url}/__fake/requests`);

const linearHook = (
  action: "created" | "prompted" | "stop",
  sessionId: string,
  identifier: string,
  text?: string,
  team = "ENG",
) =>
  sendLinearWebhook(`${worker}/hooks/linear`, SECRETS.linearWebhook, {
    action,
    sessionId,
    organizationId: ORG,
    team,
    identifier,
    ...(text !== undefined ? { text } : {}),
  });

/** Wait until the session has `count` responses; returns them. */
const waitResponses = (sessionId: string, count: number, timeoutMs = 240_000) =>
  waitFor(
    `${count} response(s) for ${sessionId}`,
    async () => {
      const list = await responses(sessionId);
      return list.length >= count ? list : undefined;
    },
    timeoutMs,
  );

/** Wait for a session sandbox that was not in `before`. */
const waitNewVm = (before: ReadonlyArray<string>, timeoutMs = 240_000) =>
  waitFor("a new session sandbox", async () => (await vms()).find((id) => !before.includes(id)), timeoutMs, 2000);

const waitVmGone = (id: string, timeoutMs = 120_000) =>
  waitFor(`sandbox ${id} to be deleted`, async () => !(await vms()).includes(id), timeoutMs, 2000);

/** The sandbox a session runs on and its runner's Boat process id (the DO's "running on" log line), newest first. */
const runningOn = (sessionId: string, source = "linear") => {
  const all = [...output.matchAll(new RegExp(`session ${source}_${sessionId} running on (\\S+) \\(runner process (\\d+)\\)`, "g"))];
  const last = all.at(-1);
  return last ? { sandboxId: last[1]!, processId: Number(last[2]) } : undefined;
};
const vmOf = (sessionId: string, source = "linear") => runningOn(sessionId, source)?.sandboxId;
/** What the runner process printed (Boat keeps a background command's output). */
const runnerLog = async (sandboxId: string, processId: number) => {
  const status = await boat(Boat.getCommandStatus({ sandboxId, processId })).catch(() => undefined);
  return status ? status.stdout + status.stderr : "";
};
/** Count of matches of `re` in the dev output after offset `from`. */
const countSince = (from: number, re: RegExp) => [...output.slice(from).matchAll(new RegExp(re.source, "g"))].length;
const keepaliveOk = (sessionKey: string, sandboxId: string) =>
  new RegExp(`session ${sessionKey}: keepalive ${sandboxId} ok`);

/** Fire the Worker's cron handler (the sandbox sweeper) and return its summary line. */
const runSweeper = async () => {
  const from = output.length;
  const response = await fetch(`${worker}/cdn-cgi/local/scheduled?cron=${encodeURIComponent(SWEEP_CRON)}`, {
    method: "POST",
  });
  expect(await response.text()).toBe("ok");
  const line = await waitFor(
    "the sweeper summary",
    () => /sweeper: (\d+) registered, (\d+) terminated/.exec(output.slice(from)) ?? undefined,
    30_000,
    250,
  );
  return { registered: Number(line[1]), terminated: Number(line[2]), log: output.slice(from) };
};

/** The registry empties right after the session's teardown (which follows its error report). */
const waitRegistryEmpty = () =>
  waitFor("an empty registry", async () => ((await runSweeper()).registered === 0 ? true : undefined), 30_000, 1000);

/**
 * Inside a session VM, act as a misbehaving agent: read the session bearer
 * from the agent process's environment (it IS visible to the agent) and try
 * to break the git proxy policy with it.
 */
/** A shell line inside a session sandbox (Boat's commands API, as the sandbox user); stdout + stderr. */
const vmShell = async (sandboxId: string, script: string) => {
  const result = await boat(Boat.executeSandboxCommand({ sandboxId, command: script, timeoutSeconds: 120 }));
  return "stdout" in result ? `${result.stdout}${result.stderr}` : "";
};

const POLICY_PROBE = String.raw`
T=$(for p in /proc/[0-9]*; do tr "\0" "\n" < $p/environ 2>/dev/null | sed -n "s/^ANTHROPIC_API_KEY=//p"; done | head -n1)
[ -n "$T" ] || { echo "NO_TOKEN"; exit 0; }
H="Authorization: Basic $(printf "x-access-token:%s" "$T" | base64 -w0)"
cd "$1"
REMOTE=$(git remote get-url origin)
echo "REMOTE=$REMOTE"
OUT=$(git -c http.extraHeader="$H" push origin HEAD:refs/heads/main 2>&1); RC=$?
echo "$OUT" | sed "s/^/PUSH_MAIN_OUT: /"; echo "PUSH_MAIN=$RC"
OUT=$(git -c http.extraHeader="$H" push origin ":refs/heads/$2" 2>&1); RC=$?
echo "$OUT" | sed "s/^/DELETE_OUT: /"; echo "DELETE_BRANCH=$RC"
git -c http.extraHeader="$H" ls-remote "$(echo "$REMOTE" | sed "s#/acme/sample.git#/acme/other.git#")" >/dev/null 2>&1; echo "OTHER_REPO=$?"
git ls-remote origin >/dev/null 2>&1; echo "NO_TOKEN_LS=$?"
git -c http.extraHeader="$H" ls-remote origin >/dev/null 2>&1; echo "OWN_LS=$?"
`;

interface Proc {
  readonly pid: number;
  readonly ppid: number;
  readonly stat: string;
  readonly args: string;
}

/** The sandbox's process table (`ps -eo pid,ppid,stat,args`). */
const vmProcesses = async (sandboxId: string) => {
  // `args`, not `comm`: Node names its main thread "MainThread".
  const raw = await vmShell(sandboxId, "ps -eo pid,ppid,stat,args");
  const procs: Proc[] = raw
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols.length >= 4)
    .map(([pid, ppid, stat, ...args]) => ({ pid: Number(pid), ppid: Number(ppid), stat: stat!, args: args.join(" ") }));
  return { raw, procs };
};

/** tini (child subreaper) → node (the runner), and no zombie anywhere under tini. */
const expectSubreaperTree = async (sandboxId: string) => {
  const { raw, procs } = await vmProcesses(sandboxId);
  const tini = procs.find((p) => p.args.startsWith(`${TINI} -s -g -- node ${RUNNER_ENTRY}`));
  const runner = tini ? procs.find((p) => p.ppid === tini.pid && p.args.includes(RUNNER_ENTRY)) : undefined;
  const under = new Set<number>(tini ? [tini.pid] : []);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) {
      if (under.has(p.ppid) && !under.has(p.pid)) {
        under.add(p.pid);
        grew = true;
      }
    }
  }
  const zombies = procs.filter((p) => under.has(p.pid) && p.stat.startsWith("Z"));
  if (!tini || !runner || zombies.length > 0) throw new Error(`unexpected sandbox process tree:\n${raw}`);
  return raw;
};

const gitRoot = (repo = "sample") => path.join(github!.state.gitRoot, "acme", `${repo}.git`);
/** Read a file at a ref straight from the fake's bare repo (local git, no HTTP). */
const showFile = (ref: string, file: string, repo = "sample") =>
  spawnSync("git", ["--git-dir", gitRoot(repo), "show", `${ref}:${file}`], { encoding: "utf8" }).stdout;
const showDocsFile = (ref: string, file: string) => showFile(ref, file, "docs");

// ── lifecycle ────────────────────────────────────────────────────────────

beforeAll(async () => {
  if (!E2E) return;
  if (!process.env["BOAT_API_KEY"]) throw new Error("E2E needs BOAT_API_KEY (session sandboxes run on Boat)");
  mkdirSync(HOME, { recursive: true });
  vmOrigin = await startTunnel();
  console.log(`[e2e] sandboxes reach the Worker at ${vmOrigin}`);
  await writeEnvFile();
  await removeStageSandboxes();

  const dataDir = path.join(HOME, `fakes-${RUN}`);
  rmSync(dataDir, { recursive: true, force: true });
  linear = startFakeLinear({ port: 4101, hostname: "0.0.0.0", organizationId: ORG });
  github = startFakeGitHub({ port: 4102, hostname: "0.0.0.0", dataDir });
  anthropic = startFakeAnthropic({ port: 4103, hostname: "0.0.0.0", mode: "scripted" });
  await github.ready;
  // The docs environment's repository, through the fake's own API.
  const seeded = await fetch(`${github.url}/__fake/repos`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ owner: "acme", name: "docs" }),
  });
  if (!seeded.ok) throw new Error(`seeding acme/docs failed: HTTP ${seeded.status}`);

  proc = spawn("bun", [alchemyBin, "dev", "--stage", STAGE, "--env-file", ENV_FILE, "--no-input"], {
    cwd: root,
    env: isolatedEnv(),
    // Own process group so teardown can Ctrl-C the whole tree.
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pump = (stream: NodeJS.ReadableStream | null) =>
    stream?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      if (process.env["DEBUG"]) process.stderr.write(text);
    });
  pump(proc.stdout);
  pump(proc.stderr);

  // The first run builds the Boat snapshots (tooling + runner, a few minutes).
  worker = await waitFor(
    "the stack output url",
    () => {
      if (proc?.exitCode !== null && proc?.exitCode !== undefined) throw new Error(`alchemy dev exited.${tail()}`);
      return /\burl:\s*['"]?(http[^\s'",}]+)/.exec(output)?.[1];
    },
    900_000,
  );
  worker = worker.replace(/\/$/, "");
  await waitFor("the Worker /health", async () => (await fetch(`${worker}/health`).catch(() => undefined))?.ok, 60_000);
}, 1_000_000);

afterAll(async () => {
  if (!E2E) return;
  if (proc?.pid) {
    const group = (signal: NodeJS.Signals) => {
      try {
        process.kill(-proc!.pid!, signal);
      } catch {
        // already gone
      }
    };
    const exited = new Promise((resolve) => proc!.once("exit", resolve));
    group("SIGINT");
    await Promise.race([exited, Bun.sleep(15_000)]);
    if (proc.exitCode === null && proc.signalCode === null) {
      group("SIGKILL");
      await Promise.race([exited, Bun.sleep(5_000)]);
    }
  }
  if (!process.env["NO_DESTROY"]) {
    // Session sandboxes are created at runtime, not as stack resources.
    await removeStageSandboxes();
    for (const id of [orphanId, cappedId]) if (id) await deleteSandbox(id);
    // Local state in .alchemy + the stage's Boat snapshots and API key.
    alchemy(["destroy", "--yes"]);
  }
  tunnel?.kill("SIGTERM");
  await Promise.all([linear?.stop(), github?.stop(), anthropic?.stop()]);
}, 400_000);

// ── the flow ─────────────────────────────────────────────────────────────

describe.skipIf(!E2E)("alchemy dev end to end", () => {
  const main = { session: `e2e_main_${RUN}`, identifier: "ENG-1", branch: "agent/eng-1" };
  let mainVm = "";
  let firstHead = "";

  test("dev runs the control plane locally (workerd) and sandboxes on Boat", () => {
    expect(worker).toMatch(/^http:\/\/localhost:1337$/);
    expect(output).not.toContain("apply failed");
    expect(output).not.toContain("api.cloudflare.com");
    expect(output).not.toMatch(/\.amazonaws\.com/);
    // The runner bundle builds without unresolved-import warnings (the SDK is external).
    expect(output).not.toContain("UNRESOLVED_IMPORT");
  });

  test("an orphan sandbox (no session) and a capped one are created directly on Boat", async () => {
    // Labelled like the stage's own sandboxes, but created with the test's key, not the Worker's.
    const labels = { "sortie.env": "sample", "alchemy.stack": STACK, "alchemy.stage": STAGE, "sortie.e2e": RUN };
    const orphan = await boat(Boat.createSandbox({ type: "small", noEnv: true, ttlSeconds: 1800, labels }));
    orphanId = orphan.sandbox.id;
    orphanCreatedAt = Date.now();
    // A second one with a tiny Boat auto-stop (checked at the end): the hard-cap backstop.
    const capped = await boat(
      Boat.createSandbox({ type: "small", noEnv: true, ttlSeconds: CAPPED_VM_SECONDS, labels: { "sortie.e2e": RUN } }),
    );
    cappedId = capped.sandbox.id;
    cappedCreatedAt = Date.now();
    await waitFor("the orphan sandbox", async () => (await vms()).includes(orphanId!), 60_000, 2000);
  });

  test("install: Linear OAuth through the fake + workspace Anthropic key", async () => {
    const install = await fetch(`${worker}/integrations/linear/install`, { redirect: "manual" });
    expect(install.status).toBe(302);
    const authorize = install.headers.get("location")!;
    expect(authorize.startsWith(`${linear!.url}/oauth/authorize`)).toBe(true);
    const consent = await fetch(authorize, { redirect: "manual" });
    const callback = consent.headers.get("location")!;
    expect(callback.startsWith(`${worker}/integrations/linear/callback?code=`)).toBe(true);
    const installed = await (await fetch(callback)).text();
    expect(installed).toContain("The agent is installed in");
    const adminToken = /name="t" value="([^"]+)"/.exec(installed)?.[1];
    expect(adminToken).toBeDefined();
    const saved = await fetch(`${worker}/integrations/linear/workspace-key`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: adminToken!, key: SECRETS.workspaceKey, action: "set" }).toString(),
    });
    expect(await saved.text()).toContain("Workspace key saved.");
  });

  test("created → ack, VM, clone + agent via proxies, push, PR, response, link", async () => {
    const before = await vms();
    const t0 = performance.now();
    const response = await linearHook("created", main.session, main.identifier);
    const webhookMs = performance.now() - t0;
    expect(response.status).toBe(200);
    console.log(`[e2e] created webhook answered in ${webhookMs.toFixed(0)}ms`);
    expect(webhookMs).toBeLessThan(1000);
    // The acknowledge thought is posted synchronously, before the webhook returns.
    const ack = await activities(main.session);
    expect(ack[0]?.content).toEqual({ type: "thought", body: "Starting a sandbox for this task…" });

    mainVm = await waitNewVm(before);
    const [answer] = await waitResponses(main.session, 1);
    const all = await activities(main.session);
    expect(all.some((a) => a.content.action === "git" && a.content.parameter === `checkout ${main.branch}`)).toBe(true);
    expect(all.some((a) => a.content.action === "Bash" && a.content.result?.includes("AGENT_CHANGES.md"))).toBe(true);

    const pr = (await pulls()).find((p) => p.head === main.branch);
    expect(pr).toBeDefined();
    expect(pr!.base).toBe("main");
    expect(pr!.author).toBe("app[bot]");
    expect(pr!.title).toContain("ENG-1");
    expect(answer!.content.body).toContain("Done: I appended a line to AGENT_CHANGES.md.");
    expect(answer!.content.body).toContain(pr!.html_url);
    const updates = await sessionUpdates(main.session);
    expect(updates.some((u) => u.input.addedExternalUrls?.some((l) => l.url === pr!.html_url))).toBe(true);

    firstHead = (await refs())[main.branch]!;
    expect(firstHead).toMatch(/^[0-9a-f]{40}$/);

    // The LLM proxy swapped the VM's session bearer for the workspace key.
    const llm = await anthropicRequests();
    expect(llm.some((r) => r.reply === "tool_use")).toBe(true);
    expect(llm.every((r) => r.apiKey === SECRETS.workspaceKey)).toBe(true);
    expect(await vms()).toContain(mainVm);
  }, 600_000);

  test("sandbox process tree after the agent ran git + bash: tini → node (runner), no zombies", async () => {
    const raw = await expectSubreaperTree(mainVm);
    console.log(`[e2e] VM process table after turn 1:\n${raw}`);
  });

  test("git proxy policy holds against the session's own bearer (from inside the VM)", async () => {
    // Under its own `tini -s`, so the probe's orphaned git children are reaped.
    const out = await vmShell(
      mainVm,
      `exec ${TINI} -s -- sh -c '${POLICY_PROBE.replace(/'/g, "'\\''")}' probe /home/user/workspace/sample ${main.branch}`,
    );
    expect(out).not.toContain("NO_TOKEN\n");
    expect(out).toContain(`REMOTE=${vmOrigin}/git/${keyOf(main.session)}/acme/sample.git`);
    console.log(`[e2e] policy probe:\n${out}`);
    expect(out).toContain("PUSH_MAIN=1"); // only refs/heads/<session branch> is writable
    // Protocol-correct report-status: git names the refused ref and the reason.
    expect(out).toMatch(/PUSH_MAIN_OUT: +! \[remote rejected\] HEAD -> main \(ref refs\/heads\/main is not writable by this session/);
    expect(out).toMatch(new RegExp(`DELETE_OUT: +! \\[remote rejected\\] ${main.branch} \\(deleting refs/heads/${main.branch} is not allowed`));
    expect(out).toContain("DELETE_BRANCH=1"); // deletes are refused
    expect(out).not.toContain("OTHER_REPO=0"); // only the session's repo
    expect(out).not.toContain("NO_TOKEN_LS=0"); // no bearer, no access
    expect(out).toContain("OWN_LS=0");
    expect(output).toContain("is not writable by this session");
  });

  test("prompted → second turn in the same VM, another push, same PR", async () => {
    await linearHook("prompted", main.session, main.identifier, "Add one more line please");
    const list = await waitResponses(main.session, 2);
    expect(list[1]!.content.body).toContain("Done:");
    expect(await vms()).toContain(mainVm);
    const head = (await refs())[main.branch];
    expect(head).toBeDefined();
    expect(head).not.toBe(firstHead);
    expect((await pulls()).filter((p) => p.head === main.branch)).toHaveLength(1);
    await expectSubreaperTree(mainVm);
  }, 300_000);

  test("keepalive probes the runner; a stopped sandbox is resumed at the next keepalive", async () => {
    const key = `${keyOf(main.session)}`;
    const id = mainVm;
    // Pings are firing every SESSION_KEEPALIVE_SECONDS.
    const from = output.length;
    await waitFor("a keepalive", () => countSince(from, keepaliveOk(key, id)) >= 1, (KEEPALIVE_SECONDS + 10) * 1000, 200);
    // Stopping saves the disk; Boat holds the machine (memory, processes) for ~10 minutes.
    await boat(Boat.stopSandbox({ sandboxId: id }));
    const stoppedAt = output.length;
    await waitFor("the keepalive to resume it", () => output.slice(stoppedAt).includes(`resumed stopped sandbox ${id} (keepalive)`), 120_000, 500);
    const resumed = output.length;
    await waitFor("a keepalive after the resume", () => countSince(resumed, keepaliveOk(key, id)) >= 1, (KEEPALIVE_SECONDS + 30) * 1000, 500);
    expect(["ready", "idle", "running"]).toContain((await describeSandbox(id))?.state ?? "gone");
    console.log(`[e2e] stopped ${id}; the next keepalive resumed it`);
  }, 240_000);

  test("a prompt for a stopped sandbox resumes it explicitly and the turn completes in the same sandbox", async () => {
    const key = `${keyOf(main.session)}`;
    const id = mainVm;
    const before = (await responses(main.session)).length;
    // Act right after a keepalive, so the prompt (not the next ping) resumes it.
    const from = output.length;
    await waitFor("a keepalive", () => countSince(from, keepaliveOk(key, id)) >= 1, (KEEPALIVE_SECONDS + 10) * 1000, 100);
    await boat(Boat.stopSandbox({ sandboxId: id }));
    await waitFor("the sandbox to stop", async () => ["archiving", "archived"].includes((await describeSandbox(id))?.state ?? ""), 60_000, 500);
    const sent = output.length;
    await linearHook("prompted", main.session, main.identifier, "One more after a stop");
    await waitFor("the explicit resume", () => output.slice(sent).includes(`resumed stopped sandbox ${id} (prompt)`), 60_000, 200);
    const list = await waitResponses(main.session, before + 1, 180_000);
    expect(list.at(-1)!.content.body).toContain("Done:");
    expect(await vms()).toContain(mainVm);
    const reconnected = output.slice(sent).includes("runner reconnected");
    console.log(`[e2e] prompt after stop: explicit resume, turn completed; runner reconnected=${reconnected}`);
  }, 300_000);

  test("stop → one 'Stopped' response, VM terminated, registry empty", async () => {
    const before = (await responses(main.session)).length;
    await linearHook("stop", main.session, main.identifier);
    await waitVmGone(mainVm);
    const list = await waitResponses(main.session, before + 1, 60_000);
    expect(list.at(-1)!.content.body).toStartWith("Stopped.");
    await Bun.sleep(2000);
    expect((await responses(main.session)).filter((r) => r.content.body?.startsWith("Stopped"))).toHaveLength(1);
    const sweep = await runSweeper();
    expect(sweep.registered).toBe(0);
  }, 200_000);

  test(`idle (${IDLE_SECONDS}s) terminates the VM; a later prompt re-provisions on the same branch`, async () => {
    const idle = { session: `e2e_idle_${RUN}`, identifier: "ENG-2", branch: "agent/eng-2" };
    const before = await vms();
    await linearHook("created", idle.session, idle.identifier);
    const vm = await waitNewVm(before);
    await waitResponses(idle.session, 1);
    const start = Date.now();
    const from = output.length;
    await waitVmGone(vm, (IDLE_SECONDS + 90) * 1000);
    const idleAfter = (Date.now() - start) / 1000;
    const pings = countSince(from, keepaliveOk(`${keyOf(idle.session)}`, vm));
    console.log(`[e2e] idle fired ${idleAfter.toFixed(0)}s after the answer, with ${pings} keepalive(s) in between`);
    // Keepalives kept arriving but did not reset the idle clock.
    expect(pings).toBeGreaterThanOrEqual(Math.floor(IDLE_SECONDS / KEEPALIVE_SECONDS) - 2);
    expect(idleAfter).toBeGreaterThan(IDLE_SECONDS - 5);
    expect(idleAfter).toBeLessThan(IDLE_SECONDS + KEEPALIVE_SECONDS + 15);
    expect(output).toContain(`session ${keyOf(idle.session)} idle; terminating its VM`);
    expect((await runSweeper()).registered).toBe(0);

    const head = (await refs())[idle.branch];
    await linearHook("prompted", idle.session, idle.identifier, "Continue after idle");
    const again = await waitNewVm(await vms());
    expect(again).not.toBe(vm);
    await waitResponses(idle.session, 2);
    expect((await refs())[idle.branch]).not.toBe(head);
    expect((await pulls()).filter((p) => p.head === idle.branch)).toHaveLength(1);
    await linearHook("stop", idle.session, idle.identifier);
    await waitVmGone(again);
  }, 600_000);

  test("VM lost (runner killed): keepalives failing past the lost window → error, failed, slot + registry freed; a prompt re-provisions", async () => {
    const lost = { session: `e2e_lost_${RUN}`, identifier: "ENG-10", branch: "agent/eng-10" };
    const key = `${keyOf(lost.session)}`;
    const before = await vms();
    await linearHook("created", lost.session, lost.identifier);
    const vm = await waitNewVm(before);
    await waitResponses(lost.session, 1);
    const head = (await refs())[lost.branch];
    expect(head).toBeDefined();
    const from = output.length;
    const killedAt = Date.now();
    // The sandbox stays RUNNING on Boat but nothing answers on the runner's port any more.
    await vmShell(vm, `pkill -KILL -f '${TINI} -s -g -- node'; pkill -KILL -f '${RUNNER_ENTRY}'; true`);
    const error = await waitFor(
      "the lost-contact error",
      async () => (await activities(lost.session)).find((a) => a.content.type === "error" && a.content.body?.startsWith("Lost contact with the sandbox")),
      (VM_LOST_MIN_OUTAGE_SECONDS + KEEPALIVE_SECONDS * 3 + 30) * 1000,
    );
    const lostAfter = (Date.now() - killedAt) / 1000;
    console.log(`[e2e] VM lost declared ${lostAfter.toFixed(0)}s after killing the runner: ${error.content.body}`);
    const log = output.slice(from);
    for (const n of [1, 2, 3]) expect(log).toContain(`session ${key}: keepalive failure ${n}`);
    // Not before the minimum outage (a short partition is survivable, see the partition step).
    expect(lostAfter).toBeGreaterThanOrEqual(VM_LOST_MIN_OUTAGE_SECONDS - KEEPALIVE_SECONDS);
    expect(log).toContain(`session ${key}: VM ${vm} lost (keepalives failing)`);
    expect(error.content.body).toContain(`\`${lost.branch}\``);
    await waitRegistryEmpty();

    // A later prompt starts a fresh VM on the same branch, which pushes again.
    await linearHook("prompted", lost.session, lost.identifier, "Try again after losing the VM");
    const fresh = await waitNewVm(await vms());
    expect(fresh).not.toBe(vm);
    await waitResponses(lost.session, 2);
    expect((await refs())[lost.branch]).not.toBe(head);
    expect((await pulls()).filter((p) => p.head === lost.branch)).toHaveLength(1);
    await linearHook("stop", lost.session, lost.identifier);
    await waitVmGone(fresh);
  }, 400_000);

  test("sandbox deleted behind the control plane's back: the next keepalive sees TERMINATED and fails the session at once", async () => {
    const gone = { session: `e2e_gone_${RUN}`, identifier: "ENG-12", branch: "agent/eng-12" };
    const key = `${keyOf(gone.session)}`;
    const before = await vms();
    await linearHook("created", gone.session, gone.identifier);
    const vm = await waitNewVm(before);
    await waitResponses(gone.session, 1);
    const id = vm;
    const from = output.length;
    // Deleted outside the control plane (a 404 reads as TERMINATED).
    expect(await deleteSandbox(id)).toBe(true);
    const error = await waitFor(
      "the platform-termination error",
      async () => (await activities(gone.session)).find((a) => a.content.type === "error" && a.content.body?.includes("shut down by the platform")),
      (KEEPALIVE_SECONDS + 30) * 1000,
    );
    console.log(`[e2e] platform termination reported: ${error.content.body}`);
    expect(error.content.body).toContain("(TERMINATED");
    const log = output.slice(from);
    expect(log).toContain(`session ${key}: VM ${id} is TERMINATED`);
    expect(log).not.toContain(`session ${key}: keepalive failure 2`); // no waiting for 3 failures
    await waitVmGone(vm, 30_000);
    expect((await runSweeper()).registered).toBe(0);
  }, 300_000);

  test("network partition mid-turn: the runner redials, resends unacked events once, gets the prompt sent during the outage; no false VM-lost", async () => {
    const part = { session: `e2e_part_${RUN}`, identifier: "ENG-15", branch: "agent/eng-15" };
    const key = `${keyOf(part.session)}`;
    const SLEEP = 20;
    const before = await vms();
    await linearHook("created", part.session, part.identifier, `Work for a while. [[fake:sleep:${SLEEP}]]`);
    const vm = await waitNewVm(before);
    await waitFor(
      "the sleeping Bash call",
      async () => (await activities(part.session)).some((a) => a.content.action === "Bash" && a.content.parameter?.includes(`sleep ${SLEEP}`)),
      240_000,
      250,
    );
    const from = output.length;
    const runner = runningOn(part.session)!;
    const log = () => runnerLog(runner.sandboxId, runner.processId);
    // Cut the sandbox's outbound traffic (Boat network policy `deny`): the runner's
    // control WebSocket to the Worker goes silent. (Inbound — the DO's keepalive
    // through Boat's port proxy — is not part of the policy.)
    await setOutbound(vm, "deny");
    const cutAt = Date.now();
    try {
      await Bun.sleep(5_000);
      // A follow-up sent while the runner is unreachable (the DO writes it into the dead socket).
      await linearHook("prompted", part.session, part.identifier, "Follow-up sent during the outage");
      // The Bash call ends inside the outage: its result is written into the dead socket too.
      // The runner notices the silence (no Ack for 2.5 heartbeats) and drops the connection.
      await waitFor("the runner to declare the connection dead", async () => (await log()).includes("no frame from the control plane"), 90_000, 2000);
      await Bun.sleep(3_000);
    } finally {
      await setOutbound(vm, "open");
    }
    const outage = (Date.now() - cutAt) / 1000;
    const reconnect = await waitFor(
      "the runner to reconnect",
      () => /runner reconnected; replacing (\d+) stale socket\(s\); resending (\d+) unacknowledged command\(s\)/.exec(output.slice(from)) ?? undefined,
      90_000,
      250,
    );
    console.log(`[e2e] partition ${outage.toFixed(0)}s; DO: ${reconnect[0]}`);
    expect(output.slice(from)).toContain(`session ${key}: runner reconnected`);
    expect(Number(reconnect[1])).toBeGreaterThanOrEqual(1); // the dead socket was still registered
    expect(Number(reconnect[2])).toBeGreaterThanOrEqual(1); // the prompt sent during the outage
    expect(await log()).toMatch(/connected \(#2\); \d+ unacknowledged event\(s\) to send/);

    // Turn 1 completes, then the follow-up runs: each reported exactly once.
    await waitResponses(part.session, 2, 240_000);
    await Bun.sleep(3_000);
    const all = await activities(part.session);
    const sleepCalls = all.filter((a) => a.content.action === "Bash" && a.content.parameter?.includes(`sleep ${SLEEP}`));
    expect(sleepCalls.filter((a) => a.content.result === undefined)).toHaveLength(1);
    expect(sleepCalls.filter((a) => a.content.result !== undefined)).toHaveLength(1);
    const answers = all.filter((a) => a.content.type === "response");
    expect(answers).toHaveLength(2);
    expect(answers.every((a) => a.content.body?.startsWith("Done:"))).toBe(true);
    const links = (await sessionUpdates(part.session)).flatMap((u) => u.input.addedExternalUrls ?? []);
    expect(links).toHaveLength(1);
    expect((await pulls()).filter((p) => p.head === part.branch)).toHaveLength(1);
    expect(showFile(part.branch, "AGENT_CHANGES.md").trim().split("\n")).toHaveLength(2); // both turns pushed
    // Keepalives failed during the partition but the VM was not declared lost.
    const doLog = output.slice(from);
    const failures = countSince(from, new RegExp(`session ${key}: keepalive failure`));
    console.log(`[e2e] keepalive failures during the partition: ${failures}; duplicates dropped: ${countSince(from, new RegExp(`session ${key}: duplicate runner event`))}`);
    expect(doLog).not.toContain(`session ${key}: VM ${vm} lost`);
    // Late frames from the replaced (closed) socket are deduped and their acks dropped quietly.
    expect(doLog).not.toContain("runner event failed");
    expect(all.some((a) => a.content.type === "error")).toBe(false);
    expect(await vms()).toContain(vm);

    await linearHook("stop", part.session, part.identifier);
    await waitVmGone(vm);
    await waitRegistryEmpty();
  }, 600_000);

  test("generic HTTP integration: signed start → auth request → personal key → PR → stop", async () => {
    const received: HttpCallbackBody[] = [];
    const callbacks = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const body = await request.text();
        const verified = await Effect.runPromise(
          verifyHttpRequest(SECRETS.http, request.headers, body).pipe(Effect.as(true), Effect.orElseSucceed(() => false)),
        );
        if (!verified) return new Response("bad signature", { status: 401 });
        received.push(JSON.parse(body) as HttpCallbackBody);
        return new Response("ok");
      },
    });
    try {
      const sessionId = `h${RUN}`;
      const tenantId = `e2e-http-${RUN}`;
      const post = async (payload: unknown) => {
        const body = JSON.stringify(payload);
        const timestamp = Date.now();
        const signature = await Effect.runPromise(signHttpRequest(SECRETS.http, body, timestamp));
        return fetch(`${worker}/hooks/http`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-sortie-timestamp": String(timestamp), "x-sortie-signature": signature },
          body,
        });
      };
      const of = (type: string) => received.filter((r) => r.activity.type === type);

      // Unsigned requests are refused.
      const unsigned = await fetch(`${worker}/hooks/http`, { method: "POST", body: "{}" });
      expect(unsigned.status).toBe(401);

      const before = await vms();
      const start = await post({
        type: "start",
        tenantId,
        sessionId,
        requester: { id: "http-user-1", name: "Grace Hopper", email: "grace@example.com" },
        task: { title: "HTTP task", body: "Please append a line to AGENT_CHANGES.md." },
        hints: { repository: "acme/sample" },
        callbackUrl: `http://127.0.0.1:${callbacks.port}/callback`,
      });
      expect(start.status).toBe(200);
      expect(of("thought")[0]?.activity).toEqual({ type: "thought", body: "Starting a sandbox for this task…" });

      // The new tenant has no Anthropic key: the agent asks for one.
      const auth = await waitFor("an auth request", () => of("auth")[0], 60_000);
      if (auth.activity.type !== "auth") throw new Error("unreachable");
      expect(await vms()).toEqual(before);
      const settingsUrl = auth.activity.url;
      expect(settingsUrl.startsWith(`${worker}/settings?t=`)).toBe(true);
      const settings = await (await fetch(settingsUrl)).text();
      expect(settings).toContain("Personal Anthropic API key");
      const token = new URL(settingsUrl).searchParams.get("t")!;
      const saved = await fetch(`${worker}/settings`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ t: token, key: SECRETS.personalKey, action: "set" }).toString(),
      });
      expect(await saved.text()).toContain("Your session is starting.");

      // Saving the key resumed the session.
      const vm = await waitNewVm(before);
      const response = await waitFor("the HTTP session response", () => of("response")[0], 240_000);
      const link = of("link")[0];
      expect(link).toBeDefined();
      if (link?.activity.type !== "link") throw new Error("expected a link");
      const linkUrl = link.activity.url;
      const pr = (await pulls()).find((p) => p.html_url === linkUrl);
      expect(pr).toBeDefined();
      expect(pr!.head).toBe(`agent/${sessionId.slice(0, 8)}`);
      if (response.activity.type !== "response") throw new Error("unreachable");
      expect(response.activity.body).toContain(pr!.html_url);
      const llm = await anthropicRequests();
      expect(llm.some((r) => r.apiKey === SECRETS.personalKey)).toBe(true);

      await post({ type: "stop", tenantId, sessionId });
      await waitVmGone(vm);
      await waitFor("the HTTP stop response", () => of("response").find((r) => r.activity.type === "response" && r.activity.body.startsWith("Stopped")), 60_000);
    } finally {
      callbacks.stop(true);
    }
  }, 600_000);

  test("Linear labels come from the enrich hook in the queue consumer, after a fast webhook", async () => {
    const enrich = { session: `e2e_enrich_${RUN}`, identifier: "ENG-9" };
    const issueId = `issue_${enrich.identifier.toLowerCase()}`;
    linear!.state.issueLabels.set(issueId, ["env:sample", "bug"]);
    const before = await vms();
    const t0 = performance.now();
    const response = await linearHook("created", enrich.session, enrich.identifier);
    const webhookMs = performance.now() - t0;
    const returnedAt = Date.now();
    expect(response.status).toBe(200);
    console.log(`[e2e] created webhook (enrich step) answered in ${webhookMs.toFixed(0)}ms`);
    expect(webhookMs).toBeLessThan(1000);

    const routed = await waitFor(
      "the routing log line",
      () =>
        new RegExp(`session ${keyOf(enrich.session)} → env (\\S+), branch agent/eng-9, tenant ${tenantKey("linear", ORG)} \\(([^)]*)\\)`).exec(
          output,
        ) ?? undefined,
      60_000,
    );
    expect(routed[1]).toBe("sample");
    expect(routed[2]).toBe("team=ENG labels=env:sample,bug");

    const graphql = await getJson<ReadonlyArray<{ query: string; variables: { id?: string }; at: string }>>(
      `${linear!.url}/__fake/graphql`,
    );
    const lookups = graphql.filter((g) => g.query.includes("IssueLabels") && g.variables.id === issueId);
    expect(lookups).toHaveLength(1);
    // Made by the queue consumer, after the webhook had already answered.
    expect(Date.parse(lookups[0]!.at)).toBeGreaterThanOrEqual(returnedAt - 5);

    const vm = await waitNewVm(before);
    await waitResponses(enrich.session, 1);
    await linearHook("stop", enrich.session, enrich.identifier);
    await waitVmGone(vm);
  }, 300_000);

  test(`hard deadline (${MAX_SECONDS}s): runner stops mid-turn, pushes, time-limit error, VM reaped`, async () => {
    const long = { session: `e2e_deadline_${RUN}`, identifier: "ENG-8", branch: "agent/eng-8" };
    const before = await vms();
    const t0 = Date.now();
    await linearHook("created", long.session, long.identifier, `Work for a long time. ${LONG_TURN_TRIGGER}`);
    const vm = await waitNewVm(before);
    // Boat's own auto-stop is the DO deadline + grace (the backstop, never the first to fire).
    const described = await describeSandbox(vm);
    expect(described?.ttlSeconds).toBe(MAX_SECONDS + HARD_CAP_GRACE_SECONDS);
    // The long Bash call has started (its change is written, then it sleeps).
    await waitFor(
      "the long Bash action",
      async () => (await activities(long.session)).some((a) => a.content.action === "Bash" && a.content.parameter?.includes("sleep")),
      240_000,
    );
    expect(await responses(long.session)).toHaveLength(0);

    const error = await waitFor(
      "the time-limit error",
      async () => (await activities(long.session)).find((a) => a.content.type === "error" && a.content.body?.startsWith("Time limit (")),
      (MAX_SECONDS + 90) * 1000,
    );
    const elapsed = (Date.now() - t0) / 1000;
    console.log(`[e2e] deadline error after ${elapsed.toFixed(0)}s: ${error.content.body}`);
    expect(error.content.body).toContain(`reached — work so far is pushed to \`${long.branch}\``);
    expect(elapsed).toBeGreaterThan(MAX_SECONDS - 5);
    expect(output).toContain(`session ${keyOf(long.session)} reached its deadline; stopping the runner`);

    await waitVmGone(vm, Math.max(5_000, (MAX_SECONDS + 60) * 1000 - (Date.now() - t0)));
    console.log(`[e2e] deadline VM gone ${((Date.now() - t0) / 1000).toFixed(0)}s after the webhook`);
    expect(Date.now() - t0).toBeLessThan((MAX_SECONDS + 60) * 1000);

    // The interrupted turn's work was committed and pushed through the git proxy.
    expect((await refs())[long.branch]).toMatch(/^[0-9a-f]{40}$/);
    expect(showFile(long.branch, "AGENT_CHANGES.md")).toContain("Long-running change by fake agent");
    const pr = (await pulls()).find((p) => p.head === long.branch);
    expect(pr).toBeDefined();
    // Registry empty; the slot comes back (proven again by the concurrency step).
    expect((await runSweeper()).registered).toBe(0);
  }, 600_000);

  test("multi-environment routing: env:docs label and team DOCS → docs (acme/docs, its own image); ENG → sample", async () => {
    const byLabel = { session: `e2e_docsl_${RUN}`, identifier: "ENG-13", team: "ENG", branch: "agent/eng-13" };
    const byTeam = { session: `e2e_docst_${RUN}`, identifier: "DOCS-1", team: "DOCS", branch: "agent/docs-1" };
    const eng = { session: `e2e_eng_${RUN}`, identifier: "ENG-14", team: "ENG", branch: "agent/eng-14" };
    linear!.state.issueLabels.set(`issue_${byLabel.identifier.toLowerCase()}`, ["env:docs"]);
    const all = [byLabel, byTeam, eng];
    await Promise.all(all.map((s) => linearHook("created", s.session, s.identifier, undefined, s.team)));
    for (const s of all) await waitResponses(s.session, 1);
    const envOf = (s: { session: string }) =>
      new RegExp(`session ${keyOf(s.session)} → env (\\S+),`).exec(output)?.[1];
    expect(envOf(byLabel)).toBe("docs");
    expect(envOf(byTeam)).toBe("docs");
    expect(envOf(eng)).toBe("sample");

    const prs = await pulls();
    for (const s of [byLabel, byTeam]) {
      const pr = prs.find((p) => p.head === s.branch);
      expect(pr?.repo).toBe("docs");
      expect(pr?.owner).toBe("acme");
      expect(showDocsFile(s.branch, "AGENT_CHANGES.md")).toContain("Change made by fake agent");
      // Its own environment (sandbox label + size), its workdir/repo and its setup command.
      const vm = vmOf(s.session)!;
      const sandbox = await describeSandbox(vm);
      expect(sandbox?.labels?.["sortie.env"]).toBe("docs");
      expect(sandbox?.labels?.["sortie.session"]).toBe(`${keyOf(s.session)}`);
      expect(sandbox?.type).toBe("small");
      const probe = await vmShell(vm, "cat /tmp/sortie-setup-docs.marker; cd /home/user/workspace/docs && git remote get-url origin; command -v bun || echo NO_BUN");
      expect(probe).toContain("setup-docs");
      expect(probe).toContain(`/git/${keyOf(s.session)}/acme/docs.git`);
      // The docs snapshot is Node-only: no Bun.
      expect(probe).toContain("NO_BUN");
      console.log(`[e2e] ${s.session} → docs: sandbox ${vm} (${sandbox?.type}), PR ${pr?.html_url}`);
    }
    const engPr = prs.find((p) => p.head === eng.branch);
    expect(engPr?.repo).toBe("sample");
    const engVm = vmOf(eng.session)!;
    expect((await describeSandbox(engVm))?.labels?.["sortie.env"]).toBe("sample");
    // The sample snapshot carries Bun.
    expect(await vmShell(engVm, "command -v bun || echo NO_BUN")).not.toContain("NO_BUN");
    console.log(`[e2e] ${eng.session} → sample: sandbox ${engVm}, PR ${engPr?.html_url}`);

    const live = all.map((s) => vmOf(s.session)!);
    await Promise.all(all.map((s) => linearHook("stop", s.session, s.identifier, undefined, s.team)));
    await waitFor("the three sandboxes deleted", async () => {
      const now = await vms();
      return live.every((id) => !now.includes(id));
    }, 120_000, 2000);
    // The sweeper lists every environment's sandboxes.
    expect((await runSweeper()).registered).toBe(0);
  }, 600_000);

  test("per-tenant concurrency: 3 parallel sessions run, a 4th is refused; all slots come back", async () => {
    const ids = [3, 4, 5, 6].map((n) => ({ session: `e2e_c${n}_${RUN}`, identifier: `ENG-${n}` }));
    const before = await vms();
    await Promise.all(ids.map((s) => linearHook("created", s.session, s.identifier)));
    const outcome = await waitFor(
      "3 responses and 1 concurrency error",
      async () => {
        const per = await Promise.all(ids.map((s) => activities(s.session)));
        const answered = per.filter((list) => list.some((a) => a.content.type === "response")).length;
        const refused = per.filter((list) =>
          list.some((a) => a.content.type === "error" && a.content.body?.includes("Concurrency limit reached")),
        ).length;
        return answered + refused === 4 ? { answered, refused } : undefined;
      },
      300_000,
    );
    expect(outcome).toEqual({ answered: 3, refused: 1 });
    const started = (await vms()).filter((id) => !before.includes(id));
    expect(started).toHaveLength(3);
    await Promise.all(ids.map((s) => linearHook("stop", s.session, s.identifier)));
    await waitFor("all session sandboxes deleted", async () => {
      const now = await vms();
      return started.every((id) => !now.includes(id));
    }, 120_000, 2000);
    expect((await runSweeper()).registered).toBe(0);

    // Every slot was released: a fresh session in the same tenant starts.
    const again = { session: `e2e_after_${RUN}`, identifier: "ENG-7" };
    const pre = await vms();
    await linearHook("created", again.session, again.identifier);
    const vm = await waitNewVm(pre);
    await waitResponses(again.session, 1);
    await linearHook("stop", again.session, again.identifier);
    await waitVmGone(vm);
  }, 900_000);

  test("cron sweeper judges the orphan sandbox and never deletes one it did not create", async () => {
    expect(orphanId).toBeDefined();
    const wait = orphanCreatedAt + ORPHAN_GRACE_MS + 5000 - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    await runSweeper();
    expect(output).toContain(`terminating orphan VM ${orphanId}`);
    // The Worker's Boat key may delete only the sandboxes it created; this one
    // was made with the test's key, so Boat refuses and the sweeper skips it.
    const skipped = output.includes(`sandbox ${orphanId} belongs to another deployment; skipped`);
    const deleted = !(await vms()).includes(orphanId!);
    console.log(`[e2e] orphan ${orphanId}: ${skipped ? "skipped (not created by the Worker's key)" : deleted ? "deleted" : "still there"}`);
    expect(skipped || deleted).toBe(true);
    // Only the orphan (made by the test) may be left over.
    expect((await vms()).filter((id) => id !== orphanId)).toHaveLength(0);
    // Keepalive failures happened only where the test broke a sandbox on purpose.
    const failures = output.split("\n").filter((line) => /keepalive failure|lost \(keepalives failing\)/.test(line));
    expect(failures.length).toBeGreaterThan(0);
    for (const line of failures) expect(line).toMatch(new RegExp(["main", "lost", "gone", "part"].map((name) => keyOf(`e2e_${name}_${RUN}`)).join("|")));
  }, 300_000);

  test("Boat enforces the auto-stop (the hard-cap backstop)", async () => {
    expect(cappedId).toBeDefined();
    const wait = cappedCreatedAt + (CAPPED_VM_SECONDS + 30) * 1000 - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    const sandbox = await waitFor(
      "the capped sandbox to stop",
      async () => {
        const got = await describeSandbox(cappedId!);
        return got && ["archiving", "archived"].includes(got.state) ? got : undefined;
      },
      120_000,
      2000,
    );
    console.log(`[e2e] capped sandbox ${cappedId}: ${sandbox.state} (stopped at ${sandbox.stoppedAt})`);
  }, 300_000);
});
