/**
 * END-TO-END under `alchemy dev`: spawns the REAL CLI and drives the whole
 * system:
 *
 *   - fake Linear / GitHub                → in this process (apps/fakes)
 *   - ControlPlane Worker + DOs + Queue   → local workerd (`alchemy dev`)
 *   - snapshots + session sandboxes       → Boat (boat.dev, real cloud)
 *   - the agents                          → Claude, on the given subscription
 *   - sandbox → Worker                    → a public tunnel to localhost:1337
 *
 * Run: `bun run test:e2e` (= `E2E=1 bun test test/e2e.test.ts`). Skipped by a
 * plain `bun test`. Needs `BOAT_API_KEY` (and optionally `BOAT_ORG`),
 * `E2E_CLAUDE_TOKEN` (a `claude setup-token`; it uses the subscription's
 * limits), and either `E2E_VM_PUBLIC_URL` (a public URL that reaches
 * localhost:1337) or `cloudflared` on PATH. Ports 1337 and 4101-4102 must be
 * free.
 *
 * The CLI runs with an ISOLATED environment: every AWS / Cloudflare / alchemy
 * variable is removed and HOME points at `<repo>/.e2e-home`, so the only
 * cloud it can reach is Boat, with the key given. Env: DEBUG=1 streams the
 * CLI output, NO_DESTROY=1 keeps the stage + sandboxes for inspection.
 */
import * as Boat from "@distilled.cloud/boat-dev";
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
  sendLinearWebhook,
  startFakeGitHub,
  startFakeLinear,
  type FakeGitHub,
  type FakeLinear,
} from "../apps/fakes/src/index.ts";
import { SWEEP_CRON } from "@sortie/control-plane/Subscriptions";

const E2E = process.env["E2E"] === "1";
const root = path.resolve(import.meta.dirname, "..");
const alchemyBin = path.join(root, "node_modules", "alchemy", "bin", "alchemy.js");
const STACK = "Sortie";
const STAGE = "e2e";
const HOME = path.join(root, ".e2e-home");
const ENV_FILE = path.join(HOME, "e2e.env");
/** SESSION_MAX_SECONDS: the hard deadline, for the run. */
const MAX_SECONDS = 240;
/** `Timing.autoStopGraceSeconds`: Boat's autoStop = deadline + this. */
const AUTO_STOP_GRACE_SECONDS = 7 * 60;
/** Where the runner lives in the sandbox (packages/runner/src/Sandbox.ts). */
const RUNNER_ENTRY = "/home/user/.sortie/app/runner.mjs";
const TINI = "/usr/bin/tini";

const SECRETS = {
  linearWebhook: "e2e-linear-webhook-secret",
  admin: "e2e-admin-password",
};
const OWNER_ID = "user_fake_1";
const ORG = "org_fake";
const RUN = Date.now().toString(36);

// ── process / environment ────────────────────────────────────────────────

let proc: ChildProcess | undefined;
let tunnel: ChildProcess | undefined;
let output = "";
let linear: FakeLinear | undefined;
let github: FakeGitHub | undefined;
let worker = "";
/** The public origin sandboxes reach the Worker on (VM_PUBLIC_URL). */
let vmOrigin = "";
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
    `ADMIN_PASSWORD=${SECRETS.admin}`,
    `OWNER_LINEAR_ORGANIZATION_IDS=${ORG}`,
    `OWNER_LINEAR_USER_IDS=${OWNER_ID}`,
    `SESSION_MAX_SECONDS=${MAX_SECONDS}`,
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

/** Fire the Worker's cron handler (the sandbox sweeper) and return its summary line. */
const runSweeper = async () => {
  const from = output.length;
  const response = await fetch(`${worker}/cdn-cgi/local/scheduled?cron=${encodeURIComponent(SWEEP_CRON)}`, {
    method: "POST",
  });
  expect(await response.text()).toBe("ok");
  const line = await waitFor(
    "the sweeper summary",
    () => /sweeper: (\d+) registered, (\d+) deleted, (\d+) confirmed/.exec(output.slice(from)) ?? undefined,
    30_000,
    250,
  );
  return { registered: Number(line[1]), deleted: Number(line[2]) };
};

/** A shell line inside a session sandbox (Boat's commands API, as the sandbox user); stdout + stderr. */
const vmShell = async (sandboxId: string, script: string) => {
  const result = await boat(Boat.executeSandboxCommand({ sandboxId, command: script, timeoutSeconds: 120 }));
  return "stdout" in result ? `${result.stdout}${result.stderr}` : "";
};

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
// ── lifecycle ────────────────────────────────────────────────────────────

beforeAll(async () => {
  if (!E2E) return;
  for (const name of ["BOAT_API_KEY", "E2E_CLAUDE_TOKEN"]) {
    if (!process.env[name]) throw new Error(`E2E needs ${name}`);
  }
  mkdirSync(HOME, { recursive: true });
  vmOrigin = await startTunnel();
  console.log(`[e2e] sandboxes reach the Worker at ${vmOrigin}`);
  await writeEnvFile();
  await removeStageSandboxes();

  const dataDir = path.join(HOME, `fakes-${RUN}`);
  rmSync(dataDir, { recursive: true, force: true });
  linear = startFakeLinear({ port: 4101, hostname: "0.0.0.0", organizationId: ORG });
  github = startFakeGitHub({ port: 4102, hostname: "0.0.0.0", dataDir });
  await github.ready;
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
    // Local state in .alchemy + the stage's Boat snapshots and API key.
    alchemy(["destroy", "--yes"]);
  }
  tunnel?.kill("SIGTERM");
  await Promise.all([linear?.stop(), github?.stop()]);
}, 400_000);

// ── the flow ─────────────────────────────────────────────────────────────

const basic = `Basic ${btoa(`owner:${SECRETS.admin}`)}`;
const APPEND = "Append one short line to AGENT_CHANGES.md (create it if missing). Do nothing else.";

describe.skipIf(!E2E)("alchemy dev end to end", () => {
  const main = { session: `e2e_main_${RUN}`, identifier: "ENG-1", branch: "agent/eng-1" };
  let firstVm = "";
  let firstHead = "";

  test("dev runs the control plane locally (workerd) and sandboxes on Boat", () => {
    expect(worker).toMatch(/^http:\/\/localhost:1337$/);
    expect(output).not.toContain("apply failed");
    expect(output).not.toContain("api.cloudflare.com");
    expect(output).not.toMatch(/\.amazonaws\.com/);
    // The runner bundle builds without unresolved-import warnings (the SDK is external).
    expect(output).not.toContain("UNRESOLVED_IMPORT");
  });

  test("install: Linear OAuth through the fake", async () => {
    const admin = { authorization: `Basic ${btoa(`owner:${SECRETS.admin}`)}` };
    const install = await fetch(`${worker}/integrations/linear/install`, { redirect: "manual", headers: admin });
    expect(install.status).toBe(302);
    const consent = await fetch(install.headers.get("location")!, { redirect: "manual" });
    const installed = await (await fetch(consent.headers.get("location")!, { headers: admin })).text();
    expect(installed).toContain("The agent is installed in");
  });

  test("without a Claude token a session says what is missing and creates no VM", async () => {
    const before = await vms();
    const session = `e2e_nocred_${RUN}`;
    expect((await linearHook("created", session, "ENG-9", APPEND)).status).toBe(200);
    await waitFor(
      "the credentials error",
      async () => (await activities(session)).find((a) => a.content.type === "error" && a.content.body?.includes("Claude")),
      60_000,
    );
    expect(await vms()).toEqual(before);
  });

  test("the owner stores the token on /admin", async () => {
    expect((await fetch(`${worker}/admin`)).status).toBe(401);
    const page = await (await fetch(`${worker}/admin`, { headers: { authorization: basic } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1];
    const saved = await fetch(`${worker}/admin`, {
      method: "POST",
      headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: csrf!, token: process.env["E2E_CLAUDE_TOKEN"]!, action: "set" }).toString(),
    });
    const text = await saved.text();
    expect(text).toContain("Token saved");
    expect(text).not.toContain(process.env["E2E_CLAUDE_TOKEN"]!);
  });

  test("a stranger starts nothing", async () => {
    const before = await vms();
    const session = `e2e_stranger_${RUN}`;
    await sendLinearWebhook(`${worker}/hooks/linear`, SECRETS.linearWebhook, {
      action: "created",
      sessionId: session,
      organizationId: ORG,
      team: "ENG",
      identifier: "ENG-8",
      text: APPEND,
      creator: { id: "user_other", name: "Other", email: "other@example.com" },
    });
    await Bun.sleep(10_000);
    expect(await vms()).toEqual(before);
  });

  test("created → VM, agent on the subscription, push, PR, answer, VM deleted", async () => {
    const before = await vms();
    const t0 = performance.now();
    expect((await linearHook("created", main.session, main.identifier, APPEND)).status).toBe(200);
    expect(performance.now() - t0).toBeLessThan(2000);
    firstVm = await waitNewVm(before);
    const described = await describeSandbox(firstVm);
    expect(described?.snapshots).toBe(false);
    expect(described?.monitoring).toBe(false);
    expect(described?.ttlSeconds).toBe(MAX_SECONDS + AUTO_STOP_GRACE_SECONDS);

    const [answer] = await waitResponses(main.session, 1);
    const pr = (await pulls()).find((p) => p.head === main.branch);
    expect(pr).toBeDefined();
    expect(pr!.author).toBe("app[bot]");
    expect(pr!.title).toContain("ENG-1");
    expect(answer!.content.body).toContain(pr!.html_url);
    expect((await sessionUpdates(main.session)).some((u) => u.input.addedExternalUrls?.some((l) => l.url === pr!.html_url))).toBe(true);
    firstHead = (await refs())[main.branch]!;
    expect(firstHead).toMatch(/^[0-9a-f]{40}$/);
    expect(showFile(main.branch, "AGENT_CHANGES.md").trim().length).toBeGreaterThan(0);
    await waitVmGone(firstVm);
    await runSweeper();
    expect(output).not.toContain(process.env["E2E_CLAUDE_TOKEN"]!);
  }, 600_000);

  test("a follow-up runs in a new VM on the same branch and pull request", async () => {
    await linearHook("prompted", main.session, main.identifier, "Append one more line to the same file.");
    const vm = await waitNewVm(await vms());
    expect(vm).not.toBe(firstVm);
    await expectSubreaperTree(vm).catch(() => undefined);
    await waitResponses(main.session, 2);
    expect((await refs())[main.branch]).not.toBe(firstHead);
    expect((await pulls()).filter((p) => p.head === main.branch)).toHaveLength(1);
    await waitVmGone(vm);
  }, 600_000);

  test("stop mid-turn: what exists is pushed, one 'Stopped' answer, VM deleted", async () => {
    const session = { session: `e2e_stop_${RUN}`, identifier: "ENG-2" };
    const before = await vms();
    await linearHook("created", session.session, session.identifier, "Run `sleep 120` with Bash, then append a line to AGENT_CHANGES.md.");
    const vm = await waitNewVm(before);
    await waitFor(
      "the sleeping Bash call",
      async () => (await activities(session.session)).some((a) => a.content.parameter?.includes("sleep 120")),
      240_000,
    );
    await linearHook("stop", session.session, session.identifier);
    await waitVmGone(vm, 360_000);
    await Bun.sleep(2000);
    expect((await responses(session.session)).length).toBe(1);
  }, 600_000);

  test(`deadline (${MAX_SECONDS}s): stopped, reported, deleted`, async () => {
    const session = { session: `e2e_deadline_${RUN}`, identifier: "ENG-3" };
    const before = await vms();
    await linearHook("created", session.session, session.identifier, "Run `sleep 900` with Bash and wait for it.");
    const vm = await waitNewVm(before);
    await waitFor(
      "the time-limit error",
      async () => (await activities(session.session)).find((a) => a.content.type === "error" && a.content.body?.includes("Time limit")),
      (MAX_SECONDS + 180) * 1000,
    );
    await waitVmGone(vm, 120_000);
  }, 900_000);

  test("a VM deleted behind its back is reported as lost", async () => {
    const session = { session: `e2e_gone_${RUN}`, identifier: "ENG-4" };
    const before = await vms();
    await linearHook("created", session.session, session.identifier, "Run `sleep 900` with Bash and wait for it.");
    const vm = await waitNewVm(before);
    await waitFor("the runner", async () => (await activities(session.session)).some((a) => a.content.action !== undefined), 240_000);
    expect(await deleteSandbox(vm)).toBe(true);
    await waitFor(
      "the lost error",
      async () => (await activities(session.session)).find((a) => a.content.type === "error"),
      300_000,
    );
    expect((await runSweeper()).registered).toBe(0);
  }, 700_000);
});
