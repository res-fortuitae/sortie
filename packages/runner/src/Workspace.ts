/**
 * The session's checkout, through the `git` CLI.
 *
 * The bearer reaches git only as `GIT_CONFIG_*` variables of the network
 * commands, scoped to the proxy's URL: never argv, `.git/config` or the
 * runner's own environment, and a repository `url.*.insteadOf` cannot send it
 * elsewhere. Repository hooks, credential helpers and user config never run.
 */
import { type CheckoutObservation, PushFailureReason, type RescueKind } from "@sortie/core";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { commitMessage } from "./CommitMessage.ts";
import { Host } from "./Host.ts";
import { Processes, type ProcessResult } from "./Processes.ts";
import { classifyPushFailure } from "./PushFailure.ts";
import { basicAuthHeader, redactText, sessionSecrets, StartedSession } from "./StartedSession.ts";
import { tail, truncate } from "./Text.ts";

export class GitError extends Schema.TaggedError<GitError>()("GitError", {
  operation: Schema.String,
  message: Schema.String,
}) {}

export class AgentSourceRefused extends Schema.TaggedError<AgentSourceRefused>()("AgentSourceRefused", {
  message: Schema.String,
}) {}

/** The requested work target does not match the remote: its head moved, or the branch is gone. Never worked around. */
export class WorkTargetRefused extends Schema.TaggedError<WorkTargetRefused>()("WorkTargetRefused", {
  code: Schema.Literals(["work_target_moved", "unsupported_target"]),
  message: Schema.String,
}) {}

export class PushError extends Schema.TaggedError<PushError>()("PushError", {
  reason: PushFailureReason,
  message: Schema.String,
}) {}

export interface WorkspaceState {
  readonly headSha: string;
  /** Commits not yet on the remote session branch. */
  readonly ahead: number;
  readonly dirty: boolean;
  /** A merge, rebase, cherry-pick or another git process is under way. */
  readonly busy: boolean;
}

export interface RescueArtifact {
  readonly kind: RescueKind;
  readonly headSha: string;
  readonly data: Uint8Array;
}

export interface Leftovers {
  readonly artifacts: ReadonlyArray<RescueArtifact>;
  /** What could not be looked into or packed. */
  readonly missed: ReadonlyArray<string>;
}

export class Workspace extends Context.Service<
  Workspace,
  {
    /** Bring the workdir to a clean checkout of the base branch (clone, or reset a pre-baked one). */
    readonly prepare: Effect.Effect<void, GitError>;
    /**
     * Check out the session branch, continuing the remote one when it exists. With an expected head (a requested
     * work target), the remote branch must exist at exactly that commit, or nothing starts.
     */
    readonly checkoutBranch: Effect.Effect<{ readonly reused: boolean }, GitError | WorkTargetRefused>;
    readonly verifyAgentSource: Effect.Effect<void, GitError | AgentSourceRefused>;
    /** The repository's CLAUDE.md / AGENTS.md, bounded; `null` when it has none. */
    readonly notes: Effect.Effect<string | null, GitError>;
    /** Commits of the branch and uncommitted files, for a prompt. */
    readonly summary: Effect.Effect<{ readonly log: string; readonly status: string }, GitError>;
    readonly state: Effect.Effect<WorkspaceState, GitError>;
    /** Commit what git can of the tree; nothing when it is clean. */
    readonly commitAll: (message: string, coAuthors: ReadonlyArray<string>) => Effect.Effect<void, GitError>;
    /**
     * Push one commit to the session branch as a compare-and-swap: the remote branch must still be at the head this
     * checkout last saw (at checkout, or its own last push; absent when the branch did not exist), and the commit must
     * descend from it. Never forced over anyone else's commits.
     */
    readonly push: (sha: string) => Effect.Effect<void, PushError>;
    /** The checkout as git reports it: the head right after checkout, and now. `null` before checkout. */
    readonly inspected: Effect.Effect<CheckoutObservation | null>;
    /**
     * What only exists here: a bundle of the unpushed commits of any branch and the
     * stash, and a patch of everything uncommitted and of repositories inside the checkout.
     */
    readonly rescue: Effect.Effect<Leftovers, GitError>;
  }
>()("@sortie/runner/Workspace") {}

const PUSH_TIMEOUT = Duration.minutes(5);
/** How a refused compare-and-swap reads in a push failure (the runner and the git proxy say the same). */
export const STALE_HEAD = "stale head";
const FETCH_TIMEOUT = Duration.minutes(15);
const MAX_NOTES = 32 * 1024;
const NOTE_FILES = ["CLAUDE.md", "AGENTS.md"];
const IN_PROGRESS = ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"];

/** `git -c` settings as environment, which no other process's command line shows. */
const gitConfigEnv = (settings: ReadonlyArray<readonly [string, string | Redacted.Redacted<string>]>) => ({
  GIT_CONFIG_COUNT: String(settings.length),
  ...Object.fromEntries(
    settings.flatMap(([key, value], index): ReadonlyArray<readonly [string, string | Redacted.Redacted<string>]> => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
});

const HARDENING: ReadonlyArray<readonly [string, string]> = [
  // A pre-baked repository may be owned by another uid.
  ["safe.directory", "*"],
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["commit.gpgSign", "false"],
  ["credential.helper", ""],
  ["http.followRedirects", "false"],
];

const layerWorkspaceEffect = Effect.gen(function* () {
  const session = yield* StartedSession;
  const processes = yield* Processes;
  const host = yield* Host;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { workdir, cloneUrl, baseBranch, branch } = session.repo;
  /** The last commit the remote took: its tracking ref is the agent's to change. */
  const lastPushed = yield* Ref.make(Option.none<string>());
  /**
   * The remote head the next push must replace: the branch's head at checkout (`null`: it did not exist), then each
   * successful push. `undefined` before checkout: nothing may be pushed.
   */
  const expectedRemote = yield* Ref.make<string | null | undefined>(undefined);
  /** HEAD right after checkout, before the agent ran. */
  const startHead = yield* Ref.make<string | null>(null);
  const redact = redactText(sessionSecrets(session));
  const gitDir = path.join(workdir, ".git");
  const baseRef = `refs/remotes/origin/${baseBranch}`;
  const remoteRef = `refs/remotes/origin/${branch}`;

  interface GitOptions {
    readonly network?: boolean;
    readonly cwd?: string;
    readonly indexFile?: string;
  }

  const exec = (args: ReadonlyArray<string>, options: GitOptions = {}): Effect.Effect<ProcessResult, GitError> =>
    processes
      .run("git", args, {
        cwd: options.cwd ?? workdir,
        extendEnv: false,
        env: {
          ...host.env,
          ...gitConfigEnv([
            ...HARDENING,
            ...(options.network
              ? ([
                  [
                    `http.${cloneUrl}.extraHeader`,
                    Redacted.make(`Authorization: ${basicAuthHeader(Redacted.value(session.sessionToken))}`),
                  ],
                ] as const)
              : []),
          ]),
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "true",
          GIT_ALLOW_PROTOCOL: "http:https:file",
          // The agent can write `.git/` (it commits): a `commondir` it plants must not lend the checkout another
          // repository's config. Its own config and hooks are write-protected in its sandbox.
          ...(options.cwd === undefined && args[0] !== "init" ? { GIT_COMMON_DIR: gitDir } : {}),
          LC_ALL: "C",
          ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}),
        },
      })
      .pipe(
        Effect.mapError((error) => new GitError({ operation: args[0] ?? "git", message: redact(error.message) })),
      );

  const output = (result: ProcessResult) => redact(tail(`${result.stderr}\n${result.stdout}`.trim(), 4000));

  const git = (args: ReadonlyArray<string>, options?: GitOptions): Effect.Effect<string, GitError> =>
    exec(args, options).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.succeed(result.stdout)
          : Effect.fail(
              new GitError({
                operation: args[0] ?? "git",
                message: `git ${args[0]} exited with ${result.exitCode}: ${output(result)}`,
              }),
            ),
      ),
    );

  const network = (args: ReadonlyArray<string>, options?: GitOptions) =>
    git(args, { ...options, network: true }).pipe(
      Effect.timeoutOrElse({
        duration: FETCH_TIMEOUT,
        orElse: () => Effect.fail(new GitError({ operation: args[0] ?? "git", message: "timed out" })),
      }),
    );

  const files = <A, E extends { readonly message: string }, R>(operation: string, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((error) => new GitError({ operation, message: error.message })));

  const fetchBranch = (name: string) =>
    network(["fetch", "-q", "--no-tags", cloneUrl, `+refs/heads/${name}:refs/remotes/origin/${name}`]);

  const prepare = Effect.gen(function* () {
    if (!(yield* files("prepare", fs.exists(gitDir)))) {
      const parent = path.dirname(workdir);
      const present = yield* files("prepare", fs.exists(workdir));
      const empty = !present || (yield* files("prepare", fs.readDirectory(workdir))).length === 0;
      if (empty) {
        yield* files("prepare", fs.makeDirectory(parent, { recursive: true }));
        yield* network(["clone", "-q", "--no-tags", "--branch", baseBranch, cloneUrl, workdir], { cwd: parent });
      } else {
        // Files without a repository (pre-baked sources): adopt them.
        yield* git(["init", "-q"]);
      }
    }
    // A snapshot's origin may point anywhere: always the proxy.
    yield* git(["remote", "set-url", "origin", cloneUrl]).pipe(
      Effect.catch(() => git(["remote", "add", "origin", cloneUrl])),
    );
    yield* fetchBranch(baseBranch);
    yield* git(["checkout", "-q", "-f", "-B", baseBranch, baseRef]);
    yield* git(["reset", "-q", "--hard", baseRef]);
    yield* git(["clean", "-q", "-fd"]);
    yield* git(["config", "user.name", session.git.authorName]);
    yield* git(["config", "user.email", session.git.authorEmail]);
  }).pipe(Effect.withSpan("Workspace.prepare"));

  const checkoutBranch = Effect.gen(function* () {
    const found = yield* network(["ls-remote", "--heads", cloneUrl, `refs/heads/${branch}`]);
    const reused = found.trim().length > 0;
    const expected = session.repo.expectedHead ?? null;
    if (expected !== null) {
      // Compare-and-swap on the work target: continue only the exact head the requester verified.
      const remote = found.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (!reused) {
        return yield* new WorkTargetRefused({ code: "unsupported_target", message: `The work branch ${branch} does not exist on the remote.` });
      }
      if (remote !== expected.toLowerCase()) {
        return yield* new WorkTargetRefused({ code: "work_target_moved", message: `The work branch ${branch} is at ${remote.slice(0, 12)}, not the expected ${expected.slice(0, 12)}.` });
      }
    }
    if (reused) yield* fetchBranch(branch);
    yield* git(["checkout", "-q", "-B", branch, reused ? remoteRef : baseRef]);
    const head = (yield* git(["rev-parse", "HEAD"])).trim().toLowerCase();
    const pin = session.repo.inspectHead?.toLowerCase();
    if (pin !== undefined && head !== pin) {
      // A read-only pin: inspect exactly the candidate commit, never whatever the branch has moved to.
      return yield* new WorkTargetRefused({ code: "work_target_moved", message: `The checkout is at ${head.slice(0, 12)}, not the pinned commit ${pin.slice(0, 12)}.` });
    }
    yield* Ref.set(startHead, head);
    yield* Ref.set(expectedRemote, reused ? (found.trim().split(/\s+/)[0]?.toLowerCase() ?? null) : null);
    return { reused };
  }).pipe(Effect.withSpan("Workspace.checkoutBranch"));

  const markerPath = "agents/package.json";
  const marker = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ name: Schema.Literal("@sortie/agents") })));
  const verifyAgentSource = Effect.gen(function* () {
    if (session.agent.bundle.spec.allowAgentSource === true) return;
    for (const ref of [baseRef, "HEAD"]) {
      // Inspect regular tracked blobs, so neither a symlink nor a submodule is followed.
      const entry = yield* git(["ls-tree", ref, "--", markerPath]);
      if (!/^100(?:644|755) blob /.test(entry)) continue;
      const object = `${ref}:${markerPath}`;
      const size = Number(yield* git(["cat-file", "-s", object]));
      if (size > 64 * 1024) continue;
      if (Option.isSome(marker(yield* git(["cat-file", "blob", object])))) {
        return yield* new AgentSourceRefused({
          message: `Agent "${session.agent.bundle.spec.name}" requires allowAgentSource to work on a checkout containing @sortie/agents.`,
        });
      }
    }
  });

  const readNote = (name: string) =>
    Effect.gen(function* () {
      const file = path.join(workdir, name);
      if (!(yield* fs.exists(file))) return Option.none<string>();
      // A link out of the checkout is not the repository's note.
      const [root, target] = yield* Effect.all([fs.realPath(workdir), fs.realPath(file)]);
      if (!target.startsWith(`${root}${path.sep}`)) return Option.none<string>();
      const text = (yield* fs.readFileString(target)).trim();
      return text.length > 0 ? Option.some(`## ${name}\n${text}`) : Option.none<string>();
    });

  const notes = files(
    "notes",
    Effect.forEach(NOTE_FILES, readNote).pipe(
      Effect.map((found) => {
        const text = [...new Set(found.flatMap(Option.toArray))].join("\n\n");
        return text.length > 0 ? truncate(text, MAX_NOTES) : null;
      }),
    ),
  );

  const base = exec(["rev-parse", "--verify", "--quiet", `${remoteRef}^{commit}`]).pipe(
    Effect.map((result) => (result.exitCode === 0 ? remoteRef : baseRef)),
  );
  const taken = Ref.get(lastPushed).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<ReadonlyArray<string>>([]),
        onSome: (sha) =>
          exec(["cat-file", "-e", `${sha}^{commit}`]).pipe(Effect.map(({ exitCode }) => (exitCode === 0 ? [sha] : []))),
      }),
    ),
  );
  const headSha = git(["rev-parse", "HEAD"]).pipe(Effect.map((out) => out.trim()));
  const isDirty = git(["status", "--porcelain"]).pipe(Effect.map((out) => out.trim().length > 0));

  const state = Effect.gen(function* () {
    const ahead = yield* git(["rev-list", "--count", "HEAD", "--not", yield* base, ...(yield* taken)]);
    const inProgress = yield* files(
      "state",
      Effect.forEach(IN_PROGRESS, (name) => fs.exists(path.join(gitDir, name)), { concurrency: "unbounded" }),
    );
    return {
      headSha: yield* headSha,
      ahead: Number.parseInt(ahead.trim(), 10) || 0,
      dirty: yield* isDirty,
      busy: inProgress.some(Boolean),
    };
  });

  const commitAll = (message: string, coAuthors: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (!(yield* isDirty)) return;
      // Says no to a repository without commits; everything else is added all the same.
      yield* exec(["add", "-A", "--ignore-errors"]);
      const staged = yield* exec(["diff", "--cached", "--quiet"]);
      if (staged.exitCode === 0) return;
      yield* git(["commit", "-q", "--no-verify", "-m", redact(commitMessage(message, coAuthors))]);
    }).pipe(Effect.withSpan("Workspace.commitAll"));

  const refuse = (reason: PushFailureReason, message: string) => Effect.fail(new PushError({ reason, message }));

  const push = (sha: string) =>
    Effect.gen(function* () {
      const expected = yield* Ref.get(expectedRemote);
      if (expected === undefined) return yield* refuse("rejected", "the branch was not checked out; nothing is pushed");
      if (expected !== null) {
        // Fast-forward only: the commit must contain what the remote branch has.
        const descends = yield* exec(["merge-base", "--is-ancestor", expected, sha]).pipe(
          Effect.mapError(({ message }) => new PushError({ reason: "unknown", message })),
        );
        if (descends.exitCode !== 0) {
          return yield* refuse("non_fast_forward", `${STALE_HEAD}: ${sha.slice(0, 12)} does not descend from the branch head ${expected.slice(0, 12)}`);
        }
      }
      // Compare-and-swap: git sends the expected head as the old value, and the remote updates only from exactly it.
      const lease = `--force-with-lease=refs/heads/${branch}:${expected ?? ""}`;
      const result = yield* exec(["push", "--porcelain", "--no-verify", lease, cloneUrl, `${sha}:refs/heads/${branch}`], { network: true }).pipe(
        Effect.timeoutOrElse({
          duration: PUSH_TIMEOUT,
          orElse: () => Effect.fail(new GitError({ operation: "push", message: "operation timed out" })),
        }),
        Effect.mapError(({ message }) => new PushError({ reason: classifyPushFailure(message), message })),
      );
      if (result.exitCode !== 0) {
        const message = output(result);
        return yield* refuse(classifyPushFailure(message), message);
      }
      yield* Ref.set(lastPushed, Option.some(sha));
      yield* Ref.set(expectedRemote, sha.toLowerCase());
      yield* Effect.ignore(exec(["update-ref", remoteRef, sha]));
    }).pipe(Effect.withSpan("Workspace.push"));

  const inspected = Effect.gen(function* () {
    const start = yield* Ref.get(startHead);
    if (start === null) return null;
    const head = yield* headSha.pipe(Effect.map((sha) => sha.toLowerCase()), Effect.orElseSucceed(() => null));
    return { startHead: start, head };
  });

  /** Every commit of this checkout the remote does not have. */
  const unpushed = Effect.gen(function* () {
    const stash = yield* exec(["rev-parse", "--verify", "--quiet", "refs/stash"]);
    return [
      "HEAD",
      "--branches",
      ...(stash.exitCode === 0 ? ["refs/stash"] : []),
      "--not",
      "--remotes=origin",
      ...(yield* taken),
    ];
  });
  const count = (revisions: ReadonlyArray<string>, options?: GitOptions) =>
    git(["rev-list", "--count", ...revisions], options).pipe(Effect.map((out) => Number.parseInt(out.trim(), 10) || 0));

  const commonDir = (cwd: string) =>
    git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd }).pipe(Effect.map((out) => out.trim()));

  /** Does a repository inside the checkout hold anything its own remote does not? */
  const holdsWork = (cwd: string) =>
    Effect.gen(function* () {
      if (!(yield* files("nested", fs.exists(path.join(cwd, ".git"))))) return false;
      const dirty = yield* git(["status", "--porcelain"], { cwd });
      if (dirty.trim().length > 0) return true;
      const born = yield* exec(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd });
      if (born.exitCode !== 0) return false;
      // The branches of a worktree are the checkout's own: the bundle has them.
      const own =
        (yield* commonDir(cwd)) === (yield* commonDir(workdir))
          ? ["HEAD", "--not", "--branches", "--remotes", ...(yield* taken)]
          : ["HEAD", "--branches", "--not", "--remotes"];
      return (yield* count(own, { cwd })) > 0;
    });

  const repositoriesInside = Effect.gen(function* () {
    const changed = yield* git(["diff", "--raw", "-z", "--no-renames", "--ignore-submodules=none", baseRef]);
    const untracked = yield* git(["ls-files", "-z", "--others", "--exclude-standard"]);
    const fields = changed.split("\0");
    const links = fields.filter((_, index) => /^:\d+ 160000 /.test(fields[index - 1] ?? ""));
    return {
      links,
      untracked: untracked.split("\0").filter((name) => name.endsWith("/")).map((name) => name.slice(0, -1)),
    };
  });

  const rescue = Effect.gen(function* () {
    const dir = yield* files("rescue", fs.makeTempDirectoryScoped({ prefix: "sortie-rescue-" }));
    const sha = yield* headSha;
    const missed = yield* Ref.make<ReadonlyArray<string>>([]);
    /** One part that fails does not cost the others. */
    const part = <A>(name: string, effect: Effect.Effect<A, GitError>, otherwise: A) =>
      effect.pipe(
        Effect.catch((error) =>
          Ref.update(missed, (all) => [...all, `${name}: ${error.message}`]).pipe(Effect.as(otherwise)),
        ),
      );
    const read = (file: string) => files("rescue", fs.readFile(path.join(dir, file)));
    const bundle = Effect.gen(function* () {
      const revisions = yield* unpushed;
      if ((yield* count(revisions)) === 0) return new Uint8Array();
      yield* git(["bundle", "create", "-q", path.join(dir, "work.bundle"), ...revisions]);
      return yield* read("work.bundle");
    });
    // Own index: untracked files are included and the real index stays as it is.
    const patch = (name: string, tree: string, diff: ReadonlyArray<string>, cwd?: string) =>
      Effect.gen(function* () {
        const indexFile = path.join(dir, `${name}.index`);
        const options = { indexFile, ...(cwd === undefined ? {} : { cwd }) };
        yield* git(["read-tree", tree], options);
        yield* exec(["add", "-A", "--ignore-errors"], options);
        yield* git(
          [
            "diff",
            "--cached",
            "--binary",
            "--no-ext-diff",
            "--no-textconv",
            `--output=${path.join(dir, `${name}.patch`)}`,
            ...diff,
          ],
          options,
        );
        return yield* read(`${name}.patch`);
      });
    // Git will not look into it from outside: every file of its own, as if new.
    const inner = (name: string, index: number) =>
      Effect.gen(function* () {
        const cwd = path.join(workdir, name);
        // It may be of another hash than the checkout.
        const empty = (yield* git(["hash-object", "-t", "tree", "/dev/null"], { cwd })).trim();
        return yield* patch(`nested-${index}`, "--empty", [`--src-prefix=a/${name}/`, `--dst-prefix=b/${name}/`, empty], cwd);
      });

    const none = new Uint8Array();
    const commits = yield* part("commits", bundle, none);
    const { links, untracked } = yield* part("repositories", repositoriesInside, { links: [], untracked: [] });
    const inside = yield* Effect.filter([...links, ...untracked], (name) => part(name, holdsWork(path.join(workdir, name)), false));
    const outer = patch("work", "HEAD", ["HEAD", "--", ".", ...[...inside, ...untracked].map((name) => `:(exclude,literal)${name}`)]);
    const patches = [
      yield* part("files", Effect.flatMap(isDirty, (dirty) => (dirty ? outer : Effect.succeed(none))), none),
      ...(yield* Effect.forEach(inside, (name, index) => part(name, inner(name, index), none))),
    ];
    const data = new Uint8Array(patches.reduce((size, bytes) => size + bytes.length, 0));
    patches.reduce((offset, bytes) => (data.set(bytes, offset), offset + bytes.length), 0);
    return {
      artifacts: [
        ...(commits.length > 0 ? [{ kind: "git-bundle" as const, headSha: sha, data: commits }] : []),
        ...(data.length > 0 ? [{ kind: "patch" as const, headSha: sha, data }] : []),
      ],
      missed: yield* Ref.get(missed),
    };
  }).pipe(Effect.scoped, Effect.withSpan("Workspace.rescue"));

  const summary = Effect.all({
    log: git(["log", "--oneline", "-n", "50", `${baseRef}..HEAD`]).pipe(Effect.map((out) => out.trim())),
    status: git(["status", "--short"]).pipe(Effect.map((out) => truncate(out.trim(), 4000))),
  });

  return Workspace.of({ prepare, checkoutBranch, verifyAgentSource, notes, summary, state, commitAll, push, inspected, rescue });
});

export const layerWorkspace: Layer.Layer<
  Workspace,
  never,
  StartedSession | Processes | Host | FileSystem.FileSystem | Path.Path
> = Layer.effect(Workspace, layerWorkspaceEffect);
