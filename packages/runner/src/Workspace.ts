/**
 * The session's checkout, through the `git` CLI.
 *
 * The bearer reaches git only as `GIT_CONFIG_*` variables of the network
 * commands, scoped to the proxy's URL: never argv, `.git/config` or the
 * runner's own environment, and a repository `url.*.insteadOf` cannot send it
 * elsewhere. Repository hooks, credential helpers and user config never run.
 */
import { PushFailureReason, type RescueKind } from "@sortie/core";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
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

export class Workspace extends Context.Service<
  Workspace,
  {
    /** Bring the workdir to a clean checkout of the base branch (clone, or reset a pre-baked one). */
    readonly prepare: Effect.Effect<void, GitError>;
    /** Check out the session branch, continuing the remote one when it exists. */
    readonly checkoutBranch: Effect.Effect<{ readonly reused: boolean }, GitError>;
    /** The repository's CLAUDE.md / AGENTS.md, bounded; `null` when it has none. */
    readonly notes: Effect.Effect<string | null, GitError>;
    /** Commits of the branch and uncommitted files, for a prompt. */
    readonly summary: Effect.Effect<{ readonly log: string; readonly status: string }, GitError>;
    readonly state: Effect.Effect<WorkspaceState, GitError>;
    /** Commit everything in the tree; nothing when it is clean. */
    readonly commitAll: (message: string, coAuthors: ReadonlyArray<string>) => Effect.Effect<void, GitError>;
    /** Push one commit to the session branch. */
    readonly push: (sha: string) => Effect.Effect<void, PushError>;
    /** What only exists here: a bundle of the unpushed commits and a patch of the uncommitted changes. */
    readonly rescue: Effect.Effect<ReadonlyArray<RescueArtifact>, GitError>;
  }
>()("@sortie/runner/Workspace") {}

const PUSH_TIMEOUT = Duration.minutes(5);
const FETCH_TIMEOUT = Duration.minutes(15);
const MAX_NOTES = 32 * 1024;
const NOTE_FILES = ["CLAUDE.md", "AGENTS.md"];
const IN_PROGRESS = ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"];

/** `git -c` settings as environment, which no other process's command line shows. */
export const gitConfigEnv = (settings: ReadonlyArray<readonly [string, string | Redacted.Redacted<string>]>) => ({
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
    if (reused) yield* fetchBranch(branch);
    yield* git(["checkout", "-q", "-B", branch, reused ? remoteRef : baseRef]);
    return { reused };
  }).pipe(Effect.withSpan("Workspace.checkoutBranch"));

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
  const headSha = git(["rev-parse", "HEAD"]).pipe(Effect.map((out) => out.trim()));
  const isDirty = git(["status", "--porcelain"]).pipe(Effect.map((out) => out.trim().length > 0));

  const state = Effect.gen(function* () {
    const ahead = yield* git(["rev-list", "--count", `${yield* base}..HEAD`]);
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
      yield* git(["add", "-A"]);
      const staged = yield* exec(["diff", "--cached", "--quiet"]);
      if (staged.exitCode === 0) return;
      yield* git(["commit", "-q", "--no-verify", "-m", redact(commitMessage(message, coAuthors))]);
    }).pipe(Effect.withSpan("Workspace.commitAll"));

  const push = (sha: string) =>
    exec(["push", "--porcelain", "--no-verify", cloneUrl, `${sha}:refs/heads/${branch}`], { network: true }).pipe(
      Effect.timeoutOrElse({
        duration: PUSH_TIMEOUT,
        orElse: () => Effect.fail(new GitError({ operation: "push", message: "operation timed out" })),
      }),
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? exec(["update-ref", remoteRef, sha])
          : Effect.fail(new GitError({ operation: "push", message: output(result) })),
      ),
      Effect.mapError(({ message }) => new PushError({ reason: classifyPushFailure(message), message })),
      Effect.asVoid,
      Effect.withSpan("Workspace.push"),
    );

  const rescue = Effect.gen(function* () {
    const dir = yield* files("rescue", fs.makeTempDirectoryScoped({ prefix: "sortie-rescue-" }));
    const sha = yield* headSha;
    const artifacts: Array<RescueArtifact> = [];
    const read = (file: string) => files("rescue", fs.readFile(path.join(dir, file)));
    const { ahead } = yield* state;
    if (ahead > 0) {
      yield* git(["bundle", "create", "-q", path.join(dir, "work.bundle"), "HEAD", `^${yield* base}`]);
      artifacts.push({ kind: "git-bundle", headSha: sha, data: yield* read("work.bundle") });
    }
    if (yield* isDirty) {
      // Own index: untracked files are included and the real index stays as it is.
      const indexFile = path.join(dir, "index");
      yield* git(["read-tree", "HEAD"], { indexFile });
      yield* git(["add", "-A"], { indexFile });
      const patch = path.join(dir, "work.patch");
      yield* git(["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", `--output=${patch}`, "HEAD"], {
        indexFile,
      });
      const data = yield* read("work.patch");
      if (data.length > 0) artifacts.push({ kind: "patch", headSha: sha, data });
    }
    return artifacts;
  }).pipe(Effect.scoped, Effect.withSpan("Workspace.rescue"));

  const summary = Effect.all({
    log: git(["log", "--oneline", "-n", "50", `${baseRef}..HEAD`]).pipe(Effect.map((out) => out.trim())),
    status: git(["status", "--short"]).pipe(Effect.map((out) => truncate(out.trim(), 4000))),
  });

  return Workspace.of({ prepare, checkoutBranch, notes, summary, state, commitAll, push, rescue });
});

export const layerWorkspace: Layer.Layer<
  Workspace,
  never,
  StartedSession | Processes | Host | FileSystem.FileSystem | Path.Path
> = Layer.effect(Workspace, layerWorkspaceEffect);
