import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { basicAuthHeader, commitMessage, commitSubject, makeGitWorkspace, type GitConfig } from "../src/Git.ts";

const sh = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();

let root: string;
let bare: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sortie-git-"));
  bare = join(root, "remote.git");
  sh(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(root, "seed");
  sh(root, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "# sample\n");
  sh(seed, "add", "-A");
  sh(seed, "-c", "user.name=Seed", "-c", "user.email=seed@example.com", "commit", "-q", "-m", "init");
  sh(seed, "push", "-q", bare, "main");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const config = (workdir: string, extra: Partial<GitConfig> = {}): GitConfig => ({
  workdir,
  cloneUrl: bare,
  baseBranch: "main",
  branch: "agent/eng-1",
  authorName: "Agent",
  authorEmail: "agent@example.com",
  ...extra,
});

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

describe("helpers", () => {
  test("commit message trailers come after a blank line, deduplicated", () => {
    expect(commitMessage("Fix it", ["A <a@x>", "A <a@x>", " "])).toBe("Fix it\n\nCo-authored-by: A <a@x>\n");
    expect(commitMessage("Fix it", [])).toBe("Fix it\n");
    expect(commitMessage("  ", [])).toBe("Agent changes\n");
  });

  test("commitSubject", () => {
    expect(commitSubject("# ENG-1: Add a button\n\nbody")).toBe("ENG-1: Add a button");
    expect(commitSubject("")).toBe("Agent changes");
    expect(commitSubject("x".repeat(100)).length).toBe(72);
  });

  test("basicAuthHeader", () => {
    expect(basicAuthHeader("tok")).toBe(`Basic ${Buffer.from("x-access-token:tok").toString("base64")}`);
  });
});

describe("workspace against a local bare repo", () => {
  test("clone, branch, commit with trailers, push; nothing to push afterwards", async () => {
    const workdir = join(root, "vm1", "workspace", "sample");
    const ws = makeGitWorkspace(config(workdir, { sessionToken: "secret-token" }));
    await run(ws.prepare);
    expect(await run(ws.checkoutBranch)).toEqual({ reused: false });
    expect(sh(workdir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("agent/eng-1");
    // The token must never be persisted in the repository config.
    expect(readFileSync(join(workdir, ".git", "config"), "utf8")).not.toContain("secret-token");
    expect(readFileSync(join(workdir, ".git", "config"), "utf8")).not.toContain("extraHeader");

    expect(await run(ws.commitAndPush("nothing yet", []))).toEqual({ pushed: false });

    writeFileSync(join(workdir, "a.txt"), "hello\n");
    const pushed = await run(ws.commitAndPush("Add a.txt\n\nBecause.", ["Jane Doe <jane@example.com>"]));
    expect(pushed).toMatchObject({ pushed: true, commits: 1 });
    if (!pushed.pushed) throw new Error("unreachable");
    expect(sh(bare, "rev-parse", "refs/heads/agent/eng-1")).toBe(pushed.headSha);
    const message = sh(bare, "log", "-1", "--format=%B", "agent/eng-1");
    expect(message).toBe("Add a.txt\n\nBecause.\n\nCo-authored-by: Jane Doe <jane@example.com>");
    expect(sh(bare, "log", "-1", "--format=%an <%ae>", "agent/eng-1")).toBe("Agent <agent@example.com>");

    expect(await run(ws.commitAndPush("again", []))).toEqual({ pushed: false });

    // A commit the agent made itself is pushed too.
    writeFileSync(join(workdir, "b.txt"), "b\n");
    sh(workdir, "add", "-A");
    sh(workdir, "commit", "-q", "-m", "agent commit");
    expect(await run(ws.commitAndPush("unused", []))).toMatchObject({ pushed: true, commits: 1 });
  });

  test("existing checkout (pre-baked) is fetched + hard reset, remote branch reused", async () => {
    const workdir = join(root, "vm2", "sample");
    // Simulate a snapshot: an old clone with local junk and a foreign origin.
    sh(root, "clone", "-q", bare, workdir);
    sh(workdir, "remote", "set-url", "origin", "https://github.com/acme/sample.git");
    writeFileSync(join(workdir, "README.md"), "dirty\n");
    writeFileSync(join(workdir, "junk.txt"), "junk\n");

    const ws = makeGitWorkspace(config(workdir));
    await run(ws.prepare);
    expect(sh(workdir, "status", "--porcelain")).toBe("");
    expect(sh(workdir, "remote", "get-url", "origin")).toBe(bare);
    expect(await run(ws.checkoutBranch)).toEqual({ reused: true });
    expect(sh(workdir, "rev-parse", "HEAD")).toBe(sh(bare, "rev-parse", "refs/heads/agent/eng-1"));

    writeFileSync(join(workdir, "c.txt"), "c\n");
    const pushed = await run(ws.commitAndPush("Follow-up", []));
    expect(pushed).toMatchObject({ pushed: true, commits: 1 });
    expect(sh(bare, "rev-list", "--count", "main..agent/eng-1")).toBe("3");
  });

  test("errors are GitErrors with the token redacted", async () => {
    const ws = makeGitWorkspace(config(join(root, "vm3", "x"), { cloneUrl: join(root, "missing.git"), sessionToken: "tok123" }));
    const error = await Effect.runPromise(Effect.flip(ws.prepare));
    expect(error._tag).toBe("GitError");
    expect(error.message).not.toContain("tok123");
  });

  test("network commands send the session token as HTTP Basic via extraHeader", async () => {
    const seen: Array<string | null> = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        seen.push(request.headers.get("authorization"));
        return new Response("nope", { status: 404 });
      },
    });
    try {
      const ws = makeGitWorkspace(
        config(join(root, "vm4", "x"), {
          cloneUrl: `http://127.0.0.1:${server.port}/git/s1/acme/sample.git`,
          sessionToken: "tok-http",
        }),
      );
      const error = await Effect.runPromise(Effect.flip(ws.prepare));
      expect(error.message).not.toContain("tok-http");
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]).toBe(basicAuthHeader("tok-http"));
    } finally {
      server.stop(true);
    }
  });
});
