/**
 * The git proxy against the REAL git CLI: a local Bun server runs
 * `handleGit` (session/tenant/GitHub faked) in front of an "upstream" that
 * serves a temp bare repo through `git receive-pack --stateless-rpc`. Asserts
 * what `git push` actually prints for refused pushes.
 */
import { SessionKey } from "@sortie/core";
import type { GitHub } from "@sortie/github";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerHttpClient } from "../src/Upstream.ts";
import { handleGit } from "../src/GitProxy.ts";
import type { ProxyGrant, SessionRpc, TenantRpc } from "../src/Rpc.ts";

const TOKEN = "session-token";
const BRANCH = "agent/eng-1";
const grant: ProxyGrant = {
  sessionKey: SessionKey.make("sess_1"),
  agent: "coder",
  push: true,
  source: "linear",
  tenantId: "t1",
  requesterId: "u1",
  repo: { owner: "acme", name: "app" },
  branch: BRANCH,
  costUsd: 0,
  maxBudgetUsd: 1,
  mcp: {},
  depth: 0,
};

let dir: string;
let bare: string;
let work: string;
/** Capabilities the fake upstream removes from its advertisement. */
let strippedCapabilities: ReadonlyArray<string> = [];
let upstream: ReturnType<typeof Bun.serve>;
let proxy: ReturnType<typeof Bun.serve>;

const gitEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: dir,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  LC_ALL: "C",
});

/** Async (the servers live in this process, so never spawnSync). */
const git = async (args: ReadonlyArray<string>, options: { cwd?: string; stdin?: Uint8Array } = {}) => {
  const child = Bun.spawn(["git", ...args], {
    cwd: options.cwd ?? dir,
    env: gitEnv(),
    stdin: options.stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
};

const remote = (owner = "acme", name = "app", token = TOKEN) =>
  `http://x-access-token:${token}@127.0.0.1:${proxy.port}/git/sess_1/${owner}/${name}.git`;

const upstreamRef = async (ref: string) =>
  (await git(["--git-dir", bare, "rev-parse", "--verify", "--quiet", ref])).exitCode === 0;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "sortie-git-cli-"));
  bare = join(dir, "upstream.git");
  work = join(dir, "work");
  for (const args of [
    ["init", "--bare", "-b", "main", bare],
    ["init", "-b", "main", work],
  ]) expect((await git(args)).exitCode).toBe(0);
  for (const args of [
    ["commit", "--allow-empty", "-m", "base"],
    ["push", bare, "main"],
    ["commit", "--allow-empty", "-m", "agent work"],
  ]) expect((await git(args, { cwd: work })).exitCode).toBe(0);

  // GitHub stand-in: smart-HTTP receive-pack over the bare repo.
  upstream = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/info/refs") && url.searchParams.get("service") === "git-receive-pack") {
        const advert = new TextDecoder().decode(
          (await git(["receive-pack", "--stateless-rpc", "--advertise-refs", bare])).stdout,
        );
        // Rewrite the first pkt-line's capability list (and its length).
        const firstLength = Number.parseInt(advert.slice(0, 4), 16);
        const [refPart, caps] = advert.slice(4, firstLength).replace(/\n$/, "").split("\0") as [string, string];
        const kept = caps.split(" ").filter((c) => !strippedCapabilities.includes(c));
        const first = `${refPart}\0${kept.join(" ")}\n`;
        const header = `001f# service=git-receive-pack\n0000`;
        const body = `${header}${(new TextEncoder().encode(first).length + 4).toString(16).padStart(4, "0")}${first}${advert.slice(firstLength)}`;
        return new Response(body, { headers: { "content-type": "application/x-git-receive-pack-advertisement" } });
      }
      if (url.pathname.endsWith("/git-receive-pack") && request.method === "POST") {
        let body = new Uint8Array(await request.arrayBuffer());
        if (request.headers.get("content-encoding") === "gzip") body = Bun.gunzipSync(body);
        const result = await git(["receive-pack", "--stateless-rpc", bare], { stdin: body });
        return new Response(result.stdout as BodyInit, { headers: { "content-type": "application/x-git-receive-pack-result" } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const deps = {
    sessions: () => ({ authorize: (token: string) => Effect.succeed(token === TOKEN ? grant : null) }) as unknown as SessionRpc,
    tenants: () => ({ getGitHub: () => Effect.succeed(null) }) as unknown as TenantRpc,
    github: {
      installationToken: () => Effect.succeed({ token: "ghs_real" }),
      gitRemote: (repo: { owner: string; name: string }) =>
        `http://127.0.0.1:${upstream.port}/${repo.owner}/${repo.name}.git`,
    } as unknown as GitHub["Service"],
  };
  proxy = Bun.serve({
    port: 0,
    fetch: (request) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;
          return HttpServerResponse.toWeb(yield* handleGit({ ...deps, http }, HttpServerRequest.fromWeb(request)));
        }).pipe(Effect.provide(layerHttpClient)),
      ),
  });
});

afterAll(() => {
  proxy?.stop(true);
  upstream?.stop(true);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const push = (...refspecs: ReadonlyArray<string>) => git(["push", "--porcelain", remote(), ...refspecs], { cwd: work });
const pushHuman = (...refspecs: ReadonlyArray<string>) => git(["push", remote(), ...refspecs], { cwd: work });

describe("git push through the proxy (real git CLI)", () => {
  test("pushing the session branch is forwarded", async () => {
    const result = await pushHuman(`HEAD:refs/heads/${BRANCH}`);
    expect(result.stderr).not.toContain("rejected");
    expect(result.exitCode).toBe(0);
    expect(await upstreamRef(`refs/heads/${BRANCH}`)).toBe(true);
  });

  test("a push git sends in chunks, after asking with an empty one", async () => {
    for (let i = 0; i < 40; i++) {
      await Bun.write(join(work, `big${i}.bin`), crypto.getRandomValues(new Uint8Array(65536)));
    }
    expect((await git(["add", "-A"], { cwd: work })).exitCode).toBe(0);
    expect((await git(["commit", "-m", "big"], { cwd: work })).exitCode).toBe(0);
    const result = await pushHuman(`HEAD:refs/heads/${BRANCH}`);
    expect(result.stderr).not.toContain("RPC failed");
    expect(result.exitCode).toBe(0);
  });

  test("a forbidden ref shows the reason as a remote rejection", async () => {
    strippedCapabilities = [];
    const result = await pushHuman("HEAD:refs/heads/main");
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(
      `! [remote rejected] HEAD -> main (ref refs/heads/main is not writable by this session (allowed: refs/heads/${BRANCH}))`,
    );
    expect(result.stderr).toContain("remote: agent git proxy: ref refs/heads/main is not writable");
    expect(result.stderr).not.toContain("RPC failed");
  });

  test("a ref deletion shows the reason", async () => {
    const result = await pushHuman(`:refs/heads/${BRANCH}`);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(`! [remote rejected] ${BRANCH} (deleting refs/heads/${BRANCH} is not allowed)`);
    expect(await upstreamRef(`refs/heads/${BRANCH}`)).toBe(true);
  });

  test("a multi-ref push is refused as a whole", async () => {
    const result = await push(`HEAD:refs/heads/${BRANCH}`, "HEAD:refs/heads/other");
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.length).toBeGreaterThan(0);
    const porcelain = new TextDecoder().decode(result.stdout);
    expect(porcelain).toContain("refs/heads/other");
    expect(porcelain).toContain("[remote rejected] (ref refs/heads/other is not writable");
    expect(await upstreamRef("refs/heads/other")).toBe(false);
  });

  test("report-status (v1) carries the reason too", async () => {
    strippedCapabilities = ["report-status-v2"];
    try {
      const result = await pushHuman("HEAD:refs/heads/main");
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("! [remote rejected] HEAD -> main (ref refs/heads/main is not writable");
      expect(result.stderr).toContain("remote: agent git proxy:");
    } finally {
      strippedCapabilities = [];
    }
  });

  test("without side-band the report-status still carries the reason", async () => {
    strippedCapabilities = ["side-band-64k", "side-band"];
    try {
      const result = await pushHuman("HEAD:refs/heads/main");
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("! [remote rejected] HEAD -> main (ref refs/heads/main is not writable");
    } finally {
      strippedCapabilities = [];
    }
  });

  test("a client that reads no report-status still fails", async () => {
    strippedCapabilities = ["report-status", "report-status-v2"];
    try {
      const result = await pushHuman("HEAD:refs/heads/main");
      expect(result.exitCode).not.toBe(0);
      expect(await upstreamRef("refs/heads/main")).toBe(true);
    } finally {
      strippedCapabilities = [];
    }
  });

  test("another repo is refused at info/refs with a readable message", async () => {
    const result = await git(["push", remote("evil", "app"), "HEAD:refs/heads/main"], { cwd: work });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("this session may only access acme/app");
  });

  test("a bad session token is an authentication failure", async () => {
    const result = await git(["push", remote("acme", "app", "wrong"), "HEAD:refs/heads/main"], { cwd: work });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Authentication failed");
  });
});
