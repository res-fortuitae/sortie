/**
 * The git proxy against the REAL git CLI: a local Bun server runs
 * `handleGit` (session/tenant/GitHub faked) in front of an "upstream" that
 * serves a temp bare repo through `git receive-pack --stateless-rpc`. Asserts
 * what `git push` actually prints for refused pushes.
 */
import { SessionKey } from "@sortie/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Ref from "effect/Ref";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerHttpClient } from "../src/Upstream.ts";
import { handleGit } from "../src/GitProxy.ts";
import { type ProxyGrant, Sessions } from "../src/Rpc.ts";
import { BranchLeaseStore, makeBranchLeaseStore } from "../src/BranchLeases.ts";
import { makeMemoryStore } from "@sortie/testing";
import { grant, layerGitHubAppOf, layerGitHubOf, layerTenantsMemory, sessionRpc } from "./Harness.ts";

const TOKEN = "session-token";
const BRANCH = "agent/eng-1";
const granted: { current: ProxyGrant } = { current: { ...grant, sessionKey: SessionKey.make("sess_1"), branch: BRANCH } };
/** The control plane's branch leases: `sess_1` takes the (not yet existing) branch, its first push adopts the head. */
const leases = makeBranchLeaseStore(Effect.runSync(makeMemoryStore));
const target = { repo: { owner: "acme", name: "app" }, branch: BRANCH };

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
  const taken = await Effect.runPromise(leases.acquire({ ...target, holder: "sess_1", expectedHead: null }));
  expect(taken).toEqual({ _tag: "Acquired", generation: 1 });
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

  const services = Layer.mergeAll(
    Layer.succeed(Sessions, { get: () => sessionRpc({ authorize: (token) => Effect.succeed(token === TOKEN ? granted.current : null) }) }),
    layerTenantsMemory,
    layerGitHubOf({
      installationToken: () => Effect.succeed({ token: "ghs_real", expiresAt: 0 }),
      gitRemote: (repo) => `http://127.0.0.1:${upstream.port}/${repo.owner}/${repo.name}.git`,
    }),
    layerGitHubAppOf(Ref.makeUnsafe<ReadonlyArray<string>>([])),
    layerHttpClient,
    Layer.succeed(BranchLeaseStore, leases),
  );
  const handle = ManagedRuntime.make(services);
  proxy = Bun.serve({
    port: 0,
    fetch: (request) =>
      handle.runPromise(Effect.map(handleGit(HttpServerRequest.fromWeb(request)), (response) => HttpServerResponse.toWeb(response))),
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

  test("an agent that may not push cannot", async () => {
    granted.current = { ...granted.current, push: false };
    try {
      const before = await git(["--git-dir", bare, "rev-parse", `refs/heads/${BRANCH}`]);
      expect((await git(["commit", "--allow-empty", "-m", "more"], { cwd: work })).exitCode).toBe(0);
      expect((await pushHuman(`HEAD:refs/heads/${BRANCH}`)).exitCode).not.toBe(0);
      expect((await git(["--git-dir", bare, "rev-parse", `refs/heads/${BRANCH}`])).stdout).toEqual(before.stdout);
    } finally {
      granted.current = { ...granted.current, push: true };
    }
  });

  // Last: these move the lease and the branch.
  test("a session whose lease generation is stale cannot push, and a second session cannot take a held branch", async () => {
    const before = await git(["--git-dir", bare, "rev-parse", `refs/heads/${BRANCH}`]);
    // Two independent requesters name the same branch: the second is refused while the first holds it.
    expect(await Effect.runPromise(leases.acquire({ ...target, holder: "sess_2", expectedHead: null }))).toEqual({ _tag: "Busy" });
    // The first is confirmed gone (terminal) and gives it back; the second takes it at generation 2.
    await Effect.runPromise(leases.release({ ...target, holder: "sess_1", generation: 1 }));
    expect(await Effect.runPromise(leases.acquire({ ...target, holder: "sess_2", expectedHead: null }))).toEqual({ _tag: "Acquired", generation: 2 });
    expect((await git(["commit", "--allow-empty", "-m", "stale writer"], { cwd: work })).exitCode).toBe(0);
    // `sess_1`'s bearer still works here (a stopped worker whose credentials were not yet revoked): the lease refuses it.
    const stale = await pushHuman(`HEAD:refs/heads/${BRANCH}`);
    expect(stale.exitCode).not.toBe(0);
    expect(stale.stderr).toContain("write lease is held by another session");
    expect((await git(["--git-dir", bare, "rev-parse", `refs/heads/${BRANCH}`])).stdout).toEqual(before.stdout);
    // Neither the old generation of the same session.
    granted.current = { ...granted.current, sessionKey: SessionKey.make("sess_2"), leaseGeneration: 1 };
    try {
      const old = await pushHuman(`HEAD:refs/heads/${BRANCH}`);
      expect(old.exitCode).not.toBe(0);
      expect(old.stderr).toContain("write lease");
    } finally {
      granted.current = { ...granted.current, sessionKey: SessionKey.make("sess_1"), leaseGeneration: 1 };
    }
  });

  test("a push over a head the lease does not know (the branch moved outside) is refused, never forced", async () => {
    const head = new TextDecoder().decode((await git(["--git-dir", bare, "rev-parse", `refs/heads/${BRANCH}`])).stdout).trim();
    await Effect.runPromise(leases.release({ ...target, holder: "sess_2", generation: 2 }));
    expect(await Effect.runPromise(leases.acquire({ ...target, holder: "sess_1", expectedHead: head }))).toEqual({ _tag: "Acquired", generation: 3 });
    granted.current = { ...granted.current, leaseGeneration: 3 };
    // Someone pushes to the branch outside Sortie.
    const outside = join(dir, "outside");
    expect((await git(["clone", "-q", "--branch", BRANCH, bare, outside])).exitCode).toBe(0);
    expect((await git(["commit", "--allow-empty", "-m", "owner's commit"], { cwd: outside })).exitCode).toBe(0);
    expect((await git(["push", "-q", bare, `HEAD:refs/heads/${BRANCH}`], { cwd: outside })).exitCode).toBe(0);
    const moved = new TextDecoder().decode((await git(["--git-dir", bare, "rev-parse", `refs/heads/${BRANCH}`])).stdout).trim();
    // Even a forced push from the session sees the moved head as its old value: the lease refuses it.
    const forced = await git(["push", "--force", remote(), `HEAD:refs/heads/${BRANCH}`], { cwd: work });
    expect(forced.exitCode).not.toBe(0);
    expect(forced.stderr).toContain("stale head");
    expect(new TextDecoder().decode((await git(["--git-dir", bare, "rev-parse", `refs/heads/${BRANCH}`])).stdout).trim()).toBe(moved);
    // The runner's compare-and-swap push fails on the client side already.
    const cas = await git(["push", `--force-with-lease=refs/heads/${BRANCH}:${head}`, remote(), `HEAD:refs/heads/${BRANCH}`], { cwd: work });
    expect(cas.exitCode).not.toBe(0);
    expect(cas.stderr).toMatch(/stale info|rejected/);
    expect(new TextDecoder().decode((await git(["--git-dir", bare, "rev-parse", `refs/heads/${BRANCH}`])).stdout).trim()).toBe(moved);
  });

  test("the holder's own consecutive pushes continue from its last push", async () => {
    // Continue from the moved head the way a new attempt would: a new lease generation at the observed head.
    const moved = new TextDecoder().decode((await git(["--git-dir", bare, "rev-parse", `refs/heads/${BRANCH}`])).stdout).trim();
    await Effect.runPromise(leases.release({ ...target, holder: "sess_1", generation: 3 }));
    expect(await Effect.runPromise(leases.acquire({ ...target, holder: "sess_1", expectedHead: moved }))).toEqual({ _tag: "Acquired", generation: 4 });
    granted.current = { ...granted.current, leaseGeneration: 4 };
    expect((await git(["fetch", "-q", bare, `refs/heads/${BRANCH}`], { cwd: work })).exitCode).toBe(0);
    expect((await git(["reset", "-q", "--hard", "FETCH_HEAD"], { cwd: work })).exitCode).toBe(0);
    for (const message of ["one", "two"]) {
      expect((await git(["commit", "--allow-empty", "-m", message], { cwd: work })).exitCode).toBe(0);
      const head = new TextDecoder().decode((await git(["--git-dir", bare, "rev-parse", `refs/heads/${BRANCH}`])).stdout).trim();
      const result = await git(["push", `--force-with-lease=refs/heads/${BRANCH}:${head}`, remote(), `HEAD:refs/heads/${BRANCH}`], { cwd: work });
      expect(result.exitCode).toBe(0);
    }
  });
});
