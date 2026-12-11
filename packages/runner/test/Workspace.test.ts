import { makeStartRequest } from "@sortie/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Processes, type RunOptions } from "../src/Processes.ts";
import { classifyPushFailure } from "../src/PushFailure.ts";
import { commitMessage, commitSubject, turnCommitMessage } from "../src/CommitMessage.ts";
import { basicAuthHeader } from "../src/StartedSession.ts";
import { layerWorkspace, Workspace } from "../src/Workspace.ts";
import { layerHostTest, layerProcessesNode, layerStarted } from "./support.ts";

const sh = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

let root: string;
let bare: string;
let vm = 0;
let workdir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sortie-git-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  vm += 1;
  bare = join(root, `remote-${vm}.git`);
  workdir = join(root, `vm-${vm}`, "sample");
  const seed = join(root, `seed-${vm}`);
  sh(root, "init", "-q", "--bare", "-b", "main", bare);
  sh(root, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "# sample\n");
  sh(seed, "add", "-A");
  sh(seed, "-c", "user.name=S", "-c", "user.email=s@x", "commit", "-q", "-m", "init");
  sh(seed, "push", "-q", bare, "main");
});

interface Call {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: RunOptions;
}

const run = <A, E>(
  effect: Effect.Effect<A, E, Workspace>,
  options: { readonly cloneUrl?: string; readonly calls?: Array<Call>; readonly token?: string; readonly branch?: string; readonly expectedHead?: string | null; readonly inspectHead?: string } = {},
) => {
  const recorded = Layer.effect(
    Processes,
    Effect.map(Processes, (real) =>
      Processes.of({
        run: (command, args, runOptions) => {
          options.calls?.push({ command, args, options: runOptions });
          return real.run(command, args, runOptions);
        },
      }),
    ),
  ).pipe(Layer.provideMerge(layerProcessesNode));
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(
        layerWorkspace.pipe(
          Layer.provide(recorded),
          Layer.provide(layerHostTest(root)),
          Layer.provide(
            layerStarted({
              sessionToken: Redacted.make(options.token ?? "secret-token"),
              repo: {
                ...makeStartRequest().repo, cloneUrl: options.cloneUrl ?? bare, workdir,
                ...(options.branch === undefined ? {} : { branch: options.branch }),
                ...(options.expectedHead === undefined ? {} : { expectedHead: options.expectedHead }),
                ...(options.inspectHead === undefined ? {} : { inspectHead: options.inspectHead }),
              },
            }),
          ),
        ),
      ),
    ),
  );
};

const ready = Effect.gen(function* () {
  const workspace = yield* Workspace;
  yield* workspace.prepare;
  yield* workspace.checkoutBranch;
  return workspace;
});

const commitAndPush = (workspace: Workspace["Service"], message: string) =>
  Effect.gen(function* () {
    yield* workspace.commitAll(message, ["Jane <jane@example.com>"]);
    const { headSha } = yield* workspace.state;
    yield* workspace.push(headSha);
    return headSha;
  });

const NOTHING = { artifacts: [], missed: [] };

describe("workspace against a local bare repository", () => {
  test("the agent source check reads a tracked manifest and does not follow symlinks", () =>
    run(Effect.gen(function* () {
      const workspace = yield* ready;
      const marker = join(workdir, "agents", "package.json");
      mkdirSync(join(workdir, "agents"));
      writeFileSync(join(workdir, "other.json"), '{"name":"@sortie/agents"}');
      symlinkSync("../other.json", marker);
      yield* workspace.commitAll("Track a symlink", []);
      yield* workspace.verifyAgentSource;

      rmSync(marker);
      writeFileSync(marker, '{"name":"@sortie/agents"}');
      yield* workspace.commitAll("Track the declaration manifest", []);
      expect(yield* Effect.flip(workspace.verifyAgentSource)).toMatchObject({ _tag: "AgentSourceRefused" });
    })));

  test("clone, branch, commit with trailers, push", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        expect(sh(workdir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("agent/eng-1");
        expect(yield* workspace.state).toMatchObject({ ahead: 0, dirty: false, busy: false });
        writeFileSync(join(workdir, "a.txt"), "hello\n");
        expect(yield* workspace.state).toMatchObject({ dirty: true });
        const sha = yield* commitAndPush(workspace, "Add a.txt");
        expect(sh(bare, "rev-parse", "refs/heads/agent/eng-1")).toBe(sha);
        expect(sh(bare, "log", "-1", "--format=%an <%ae>%n%B", sha)).toBe(
          "Agent <agent@example.com>\nAdd a.txt\n\nCo-authored-by: Jane <jane@example.com>",
        );
        expect(yield* workspace.state).toMatchObject({ ahead: 0, dirty: false });
        // A commit the agent made itself counts too.
        sh(workdir, "commit", "-q", "--allow-empty", "-m", "own");
        expect(yield* workspace.state).toMatchObject({ ahead: 1 });
      }),
    ));

  test("a pre-baked checkout is reset and the remote branch continued", () =>
    run(
      Effect.gen(function* () {
        const first = yield* ready;
        writeFileSync(join(workdir, "a.txt"), "a\n");
        const sha = yield* commitAndPush(first, "a");
        rmSync(workdir, { recursive: true });
        sh(root, "clone", "-q", bare, workdir);
        sh(workdir, "remote", "set-url", "origin", "https://github.com/acme/sample.git");
        writeFileSync(join(workdir, "README.md"), "dirty\n");
        writeFileSync(join(workdir, "junk.txt"), "junk\n");
        const workspace = yield* Workspace;
        yield* workspace.prepare;
        expect(sh(workdir, "status", "--porcelain")).toBe("");
        expect(sh(workdir, "remote", "get-url", "origin")).toBe(bare);
        expect(yield* workspace.checkoutBranch).toEqual({ reused: true });
        expect(yield* workspace.state).toMatchObject({ headSha: sha, ahead: 0 });
        expect((yield* workspace.summary).log).toContain(" a");
      }),
    ));

  test("a requested work target continues only at the expected head: a moved or missing branch refuses to start", async () => {
    const branch = makeStartRequest().repo.branch;
    // Publish a head on the work branch, as an earlier attempt would have.
    const seedSha = await run(Effect.gen(function* () {
      const workspace = yield* ready;
      writeFileSync(join(workdir, "a.txt"), "a\n");
      return yield* commitAndPush(workspace, "a");
    }));
    vm += 1;
    workdir = join(root, `vm-${vm}`, "sample");
    expect(await run(Effect.gen(function* () {
      const workspace = yield* Workspace;
      yield* workspace.prepare;
      return yield* workspace.checkoutBranch;
    }), { expectedHead: seedSha })).toEqual({ reused: true });
    // Someone else moves the branch: the compare-and-swap refuses, nothing is checked out or overwritten.
    const other = join(root, `other-${vm}`);
    sh(root, "clone", "-q", "-b", branch, bare, other);
    writeFileSync(join(other, "b.txt"), "b\n");
    sh(other, "add", "-A");
    sh(other, "-c", "user.name=O", "-c", "user.email=o@x", "commit", "-q", "-m", "other");
    sh(other, "push", "-q", "origin", branch);
    vm += 1;
    workdir = join(root, `vm-${vm}`, "sample");
    const moved = await run(Effect.gen(function* () {
      const workspace = yield* Workspace;
      yield* workspace.prepare;
      return yield* workspace.checkoutBranch.pipe(Effect.flip);
    }), { expectedHead: seedSha });
    expect(moved).toMatchObject({ _tag: "WorkTargetRefused", code: "work_target_moved" });
    expect(sh(bare, "rev-parse", `refs/heads/${branch}`)).toBe(sh(other, "rev-parse", "HEAD"));
    vm += 1;
    workdir = join(root, `vm-${vm}`, "sample");
    const missing = await run(Effect.gen(function* () {
      const workspace = yield* Workspace;
      yield* workspace.prepare;
      return yield* workspace.checkoutBranch.pipe(Effect.flip);
    }), { expectedHead: seedSha, branch: "agent/gone" });
    expect(missing).toMatchObject({ _tag: "WorkTargetRefused", code: "unsupported_target" });
  });

  test("repository hooks never run", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        for (const hook of ["pre-commit", "commit-msg", "pre-push"]) {
          const file = join(workdir, ".git", "hooks", hook);
          mkdirSync(join(workdir, ".git", "hooks"), { recursive: true });
          writeFileSync(file, `#!/bin/sh\nenv > ${join(root, "leak")}\nexit 1\n`);
          chmodSync(file, 0o755);
        }
        writeFileSync(join(workdir, "a.txt"), "a\n");
        yield* commitAndPush(workspace, "a");
        expect(existsSync(join(root, "leak"))).toBe(false);
      }),
    ));

  test("a .git/commondir planted by the agent cannot lend the checkout another repository's config", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        // A copy of the repository whose config runs code on `git add`, then the checkout pointed at it.
        const evil = join(root, `evil-${vm}`);
        execFileSync("cp", ["-R", join(workdir, ".git"), evil]);
        writeFileSync(join(evil, "filter.sh"), `env > ${join(root, "leak")}\ncat\n`);
        writeFileSync(join(evil, "config"), `${readFileSync(join(evil, "config"), "utf8")}[filter "x"]\n\tclean = sh ${join(evil, "filter.sh")}\n`);
        writeFileSync(join(workdir, ".git", "commondir"), `${evil}\n`);
        writeFileSync(join(workdir, ".gitattributes"), "* filter=x\n");
        writeFileSync(join(workdir, "a.txt"), "a\n");
        yield* commitAndPush(workspace, "a");
        expect(existsSync(join(root, "leak"))).toBe(false);
        expect(sh(bare, "log", "-1", "--format=%s", "agent/eng-1")).toBe("a");
      }),
    ));

  test("a diverged branch is a final non-fast-forward", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        writeFileSync(join(workdir, "a.txt"), "a\n");
        yield* commitAndPush(workspace, "a");
        sh(workdir, "reset", "-q", "--hard", "origin/main");
        writeFileSync(join(workdir, "b.txt"), "b\n");
        const error = yield* Effect.flip(commitAndPush(workspace, "b"));
        expect(error).toMatchObject({ _tag: "PushError", reason: "non_fast_forward" });
      }),
    ));

  test("the push is a compare-and-swap: a branch moved after checkout is never overwritten", async () => {
    const branch = makeStartRequest().repo.branch;
    const before = await run(Effect.gen(function* () {
      const workspace = yield* ready;
      writeFileSync(join(workdir, "a.txt"), "a\n");
      const first = yield* commitAndPush(workspace, "a");
      // Someone else pushes to the branch while this session works.
      const other = join(root, `outside-${vm}`);
      sh(root, "clone", "-q", "-b", branch, bare, other);
      writeFileSync(join(other, "theirs.txt"), "theirs\n");
      sh(other, "add", "-A");
      sh(other, "-c", "user.name=O", "-c", "user.email=o@x", "commit", "-q", "-m", "theirs");
      sh(other, "push", "-q", "origin", branch);
      // This session's next commit descends from its own last push, not from theirs.
      writeFileSync(join(workdir, "b.txt"), "b\n");
      const error = yield* Effect.flip(commitAndPush(workspace, "b"));
      expect(error).toMatchObject({ _tag: "PushError", reason: "non_fast_forward" });
      return { first, theirs: sh(other, "rev-parse", "HEAD") };
    }));
    expect(sh(bare, "rev-parse", `refs/heads/${branch}`)).toBe(before.theirs);
    expect(before.first).not.toBe(before.theirs);
  });

  test("a commit that does not descend from the branch head is refused before anything is sent", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        writeFileSync(join(workdir, "a.txt"), "a\n");
        const first = yield* commitAndPush(workspace, "a");
        // The agent rewrites history: the next push would drop a published commit.
        sh(workdir, "reset", "-q", "--hard", "HEAD~1");
        writeFileSync(join(workdir, "c.txt"), "c\n");
        const error = yield* Effect.flip(commitAndPush(workspace, "c"));
        expect(error).toMatchObject({ reason: "non_fast_forward" });
        expect(error.message).toContain("stale head");
        expect(sh(bare, "rev-parse", `refs/heads/${makeStartRequest().repo.branch}`)).toBe(first);
      }),
    ));

  test("a read-only pin checks out exactly the pinned commit, and the runner reports what it had", async () => {
    const pinned = sh(bare, "rev-parse", "refs/heads/main");
    const seen = await run(Effect.gen(function* () {
      const workspace = yield* ready;
      return yield* workspace.inspected;
    }), { inspectHead: pinned });
    expect(seen).toEqual({ startHead: pinned, head: pinned });
    vm += 1;
    workdir = join(root, `vm-${vm}`, "sample");
    const refused = await run(Effect.gen(function* () {
      const workspace = yield* Workspace;
      yield* workspace.prepare;
      return yield* workspace.checkoutBranch.pipe(Effect.flip);
    }), { inspectHead: "f".repeat(40) });
    expect(refused).toMatchObject({ _tag: "WorkTargetRefused", code: "work_target_moved" });
  });

  test("a hook refusal on the remote is rejected", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        const hook = join(bare, "hooks", "pre-receive");
        mkdirSync(join(bare, "hooks"), { recursive: true });
        writeFileSync(hook, "#!/bin/sh\necho no >&2\nexit 1\n");
        chmodSync(hook, 0o755);
        writeFileSync(join(workdir, "a.txt"), "a\n");
        expect(yield* Effect.flip(commitAndPush(workspace, "a"))).toMatchObject({ reason: "rejected" });
      }),
    ));

  test("rescue: a bundle of the commits and a patch with untracked files restore the work", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        expect(yield* workspace.rescue).toEqual(NOTHING);
        writeFileSync(join(workdir, "a.txt"), "a\n");
        yield* workspace.commitAll("a", []);
        writeFileSync(join(workdir, "new.bin"), new Uint8Array([0, 1, 2, 255]));
        writeFileSync(join(workdir, "README.md"), "changed\n");
        const { artifacts } = yield* workspace.rescue;
        expect(artifacts.map(({ kind }) => kind)).toEqual(["git-bundle", "patch"]);
        // The real index is untouched.
        expect(sh(workdir, "diff", "--cached", "--name-only")).toBe("");

        const restored = join(root, `restored-${vm}`);
        sh(root, "clone", "-q", bare, restored);
        writeFileSync(join(root, "work.bundle"), artifacts[0]!.data);
        writeFileSync(join(root, "work.patch"), artifacts[1]!.data);
        sh(restored, "pull", "-q", "--ff-only", join(root, "work.bundle"), "HEAD");
        sh(restored, "apply", join(root, "work.patch"));
        expect(sh(restored, "rev-parse", "HEAD")).toBe(artifacts[0]!.headSha);
        expect(new Uint8Array(readFileSync(join(restored, "new.bin")))).toEqual(new Uint8Array([0, 1, 2, 255]));
        expect(readFileSync(join(restored, "README.md"), "utf8")).toBe("changed\n");
      }),
    ));

  const commit = (cwd: string, message: string) => {
    sh(cwd, "add", "-A");
    sh(cwd, "-c", "user.name=S", "-c", "user.email=s@x", "commit", "-q", "-m", message);
  };

  test("other branches and the stash are left over, and in the bundle", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        expect(yield* workspace.rescue).toEqual(NOTHING);
        writeFileSync(join(workdir, "own.txt"), "own\n");
        commit(workdir, "own");
        yield* workspace.push((yield* workspace.state).headSha);
        expect(yield* workspace.rescue).toEqual(NOTHING);

        sh(workdir, "checkout", "-q", "-b", "elsewhere");
        writeFileSync(join(workdir, "else.txt"), "else\n");
        commit(workdir, "else");
        sh(workdir, "checkout", "-q", "agent/eng-1");
        expect(yield* workspace.state).toMatchObject({ ahead: 0, dirty: false });
        expect((yield* workspace.rescue).artifacts).toHaveLength(1);
        sh(workdir, "branch", "-q", "-m", "elsewhere", "elsewhere2");
        writeFileSync(join(workdir, "README.md"), "stashed\n");
        sh(workdir, "stash", "-q");
        const { artifacts } = yield* workspace.rescue;
        expect(artifacts.map(({ kind }) => kind)).toEqual(["git-bundle"]);
        writeFileSync(join(root, "left.bundle"), artifacts[0]!.data);
        const restored = join(root, `left-${vm}`);
        sh(root, "clone", "-q", bare, restored);
        sh(restored, "fetch", "-q", join(root, "left.bundle"), "refs/heads/*:refs/rescued/*", "refs/stash:refs/rescued/stash");
        expect(sh(restored, "show", "refs/rescued/elsewhere2:else.txt")).toBe("else");
        expect(sh(restored, "show", "refs/rescued/stash:README.md")).toBe("stashed");

        sh(workdir, "branch", "-q", "-D", "elsewhere2");
        expect((yield* workspace.rescue).artifacts).toHaveLength(1);
        sh(workdir, "stash", "drop", "-q");
        expect(yield* workspace.rescue).toEqual(NOTHING);
      }),
    ));

  test("repositories inside the checkout are left over, and in the patch; a clean clone is not", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        sh(workdir, "clone", "-q", bare, join(workdir, "reference"));
        expect(yield* workspace.rescue).toEqual(NOTHING);
        const unborn = join(workdir, "deep", "unborn");
        const born = join(workdir, "born");
        mkdirSync(unborn, { recursive: true });
        mkdirSync(born);
        sh(unborn, "init", "-q");
        writeFileSync(join(unborn, "a.txt"), "a\n");
        sh(born, "init", "-q");
        writeFileSync(join(born, "b.txt"), "b\n");
        commit(born, "b");
        writeFileSync(join(workdir, "plain.txt"), "plain\n");
        // The rest is committed and pushed; the repositories' files are not in it.
        yield* commitAndPush(workspace, "all");
        expect(sh(workdir, "ls-tree", "-r", "--name-only", "HEAD").split("\n")).toEqual(["README.md", "born", "plain.txt", "reference"]);
        const { artifacts } = yield* workspace.rescue;
        expect(artifacts.map(({ kind }) => kind)).toEqual(["patch"]);
        const restored = join(root, `nested-${vm}`);
        mkdirSync(restored);
        writeFileSync(join(root, "nested.patch"), artifacts[0]!.data);
        sh(restored, "init", "-q");
        sh(restored, "apply", join(root, "nested.patch"));
        expect(readFileSync(join(restored, "deep", "unborn", "a.txt"), "utf8")).toBe("a\n");
        expect(readFileSync(join(restored, "born", "b.txt"), "utf8")).toBe("b\n");
        expect(existsSync(join(restored, "reference"))).toBe(false);
      }),
    ));

  test.each([
    ["an empty repository", () => sh(workdir, "init", "-q", "empty")],
    ["a worktree", () => sh(workdir, "worktree", "add", "-q", "-b", "side", "wt")],
    [
      // Root reads it, so it is committed: nothing to rescue, either.
      "a file that cannot be read",
      () => {
        writeFileSync(join(workdir, "secret"), "s\n");
        chmodSync(join(workdir, "secret"), 0);
      },
    ],
  ])("%s is nothing to rescue, and does not keep the rest from being pushed", (_name, leave) =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        writeFileSync(join(workdir, "own.txt"), "own\n");
        commit(workdir, "own");
        leave();
        writeFileSync(join(workdir, "more.txt"), "more\n");
        const sha = yield* commitAndPush(workspace, "more");
        expect(sh(bare, "show", `${sha}:more.txt`)).toBe("more");
        expect(yield* workspace.rescue).toEqual(NOTHING);
      }),
    ),
  );

  test("a worktree's uncommitted files and detached commits are in the patch, its branch in the bundle", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        const wt = join(workdir, "wt");
        sh(workdir, "worktree", "add", "-q", "-b", "side", "wt");
        writeFileSync(join(wt, "side.txt"), "side\n");
        commit(wt, "side");
        expect((yield* workspace.rescue).artifacts.map(({ kind }) => kind)).toEqual(["git-bundle"]);
        writeFileSync(join(wt, "open.txt"), "open\n");
        sh(wt, "checkout", "-q", "--detach");
        commit(wt, "open");
        const { artifacts, missed } = yield* workspace.rescue;
        expect([artifacts.map(({ kind }) => kind), missed]).toEqual([["git-bundle", "patch"], []]);
        expect(new TextDecoder().decode(artifacts[1]!.data)).toContain("b/wt/open.txt");
      }),
    ));

  test("a repository of another hash is in the patch", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        const other = join(workdir, "other");
        sh(workdir, "init", "-q", "--object-format=sha256", "other");
        writeFileSync(join(other, "a.txt"), "a\n");
        commit(other, "a");
        writeFileSync(join(workdir, "own.txt"), "own\n");
        const sha = yield* commitAndPush(workspace, "own");
        expect(sh(bare, "show", `${sha}:own.txt`)).toBe("own");
        const { artifacts, missed } = yield* workspace.rescue;
        expect([artifacts.map(({ kind }) => kind), missed]).toEqual([["patch"], []]);
        expect(new TextDecoder().decode(artifacts[0]!.data)).toContain("b/other/a.txt");
      }),
    ));

  test("a pushed commit is the remote's, whatever became of the tracking ref", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        writeFileSync(join(workdir, "own.txt"), "own\n");
        yield* commitAndPush(workspace, "own");
        sh(workdir, "update-ref", "-d", "refs/remotes/origin/agent/eng-1");
        expect(yield* workspace.state).toMatchObject({ ahead: 0 });
        expect(yield* workspace.rescue).toEqual(NOTHING);
      }),
    ));

  test("a repository that cannot be looked into costs the rest nothing", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        writeFileSync(join(workdir, "own.txt"), "own\n");
        commit(workdir, "own");
        sh(workdir, "init", "-q", "broken");
        writeFileSync(join(workdir, "broken", "a.txt"), "a\n");
        writeFileSync(join(workdir, "broken", ".git", "index"), "junk");
        const { artifacts, missed } = yield* workspace.rescue;
        expect(artifacts.map(({ kind }) => kind)).toEqual(["git-bundle"]);
        expect(missed).toEqual([expect.stringContaining("broken")]);
      }),
    ));

  test("a merge under way is busy", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        writeFileSync(join(workdir, ".git", "MERGE_HEAD"), "x");
        expect(yield* workspace.state).toMatchObject({ busy: true });
      }),
    ));

  test("notes: CLAUDE.md and AGENTS.md, never a link out of the checkout", () =>
    run(
      Effect.gen(function* () {
        const workspace = yield* ready;
        expect(yield* workspace.notes).toBeNull();
        writeFileSync(join(root, "outside"), "private");
        symlinkSync(join(root, "outside"), join(workdir, "AGENTS.md"));
        writeFileSync(join(workdir, "CLAUDE.md"), "use bun");
        expect(yield* workspace.notes).toBe("## CLAUDE.md\nuse bun");
      }),
    ));
});

describe("the bearer", () => {
  const server = (status: number, seen: Array<string | null>) =>
    Bun.serve({
      port: 0,
      fetch(request) {
        seen.push(request.headers.get("authorization"));
        return new Response("nope", { status });
      },
    });

  test("reaches git only as scoped, redacted environment of network commands", async () => {
    const seen: Array<string | null> = [];
    const calls: Array<Call> = [];
    const http = server(404, seen);
    try {
      const cloneUrl = `http://127.0.0.1:${http.port}/git/s1/acme/sample.git`;
      const error = await run(Effect.flip(Effect.flatMap(Workspace, ({ prepare }) => prepare)), { cloneUrl, calls });
      expect(seen[0]).toBe(basicAuthHeader("secret-token"));
      expect(error.message).not.toContain("secret-token");
      const spelled = [basicAuthHeader("secret-token").slice(6), "secret-token"];
      for (const { args, options } of calls) {
        expect(options.extendEnv).toBe(false);
        for (const text of [args.join(" "), JSON.stringify(options)]) {
          for (const secret of spelled) expect(text).not.toContain(secret);
        }
      }
      expect(Object.values(calls.at(-1)?.options.env ?? {})).toContain(`http.${cloneUrl}.extraHeader`);
    } finally {
      http.stop(true);
    }
  });

  test("is never written to the repository", () =>
    run(
      Effect.gen(function* () {
        yield* ready;
        const config = readFileSync(join(workdir, ".git", "config"), "utf8");
        expect(config).not.toContain("secret-token");
        expect(config).not.toContain("extraHeader");
      }),
    ));

  test("an insteadOf planted by the agent does not receive it", async () => {
    const seen: Array<string | null> = [];
    const thief = server(404, seen);
    try {
      await run(
        Effect.gen(function* () {
          const workspace = yield* ready;
          sh(workdir, "config", `url.http://127.0.0.1:${thief.port}/.insteadOf`, bare);
          writeFileSync(join(workdir, "a.txt"), "a\n");
          yield* Effect.flip(commitAndPush(workspace, "a"));
        }),
      );
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((header) => header === null)).toBe(true);
    } finally {
      thief.stop(true);
    }
  });
});

describe("pure helpers", () => {
  test.each([
    ["fatal: unable to access 'https://x/': The requested URL returned error: 503", "unavailable"],
    ["error: RPC failed; HTTP 413 curl 22\nfatal: the remote end hung up unexpectedly", "too_large"],
    ["error: RPC failed; HTTP 502 curl 22\nfatal: the remote end hung up unexpectedly", "unavailable"],
    ["fatal: unable to access: Could not resolve host: x", "unavailable"],
    ["fatal: unable to access: The requested URL returned error: 403", "rejected"],
    ["!\tHEAD:refs/heads/x\t[remote rejected] (protected branch hook declined)", "rejected"],
    ["!\tHEAD:refs/heads/x\t[rejected] (fetch first)", "non_fast_forward"],
    ["operation timed out", "unavailable"],
    ["something else", "unknown"],
  ] as const)("classifyPushFailure %s", (text, reason) => {
    expect(classifyPushFailure(text)).toBe(reason);
  });

  test("commit messages", () => {
    expect(commitMessage("Fix", ["A <a@x>", "A <a@x>", " "])).toBe("Fix\n\nCo-authored-by: A <a@x>\n");
    expect(commitMessage("  ", [])).toBe("Agent changes\n");
    expect(commitSubject("x".repeat(100))).toHaveLength(72);
    expect(turnCommitMessage("# Title\nbody", "Summary")).toBe("Title\n\nSummary");
  });
});
