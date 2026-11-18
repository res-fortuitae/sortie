/**
 * Git operations for a session's workspace, via the `git` CLI.
 *
 * Auth: the git proxy accepts HTTP Basic `x-access-token:<sessionToken>`. The
 * header is passed per network command as `-c http.extraHeader=…` so the
 * token never lands in `.git/config` (where the agent could read it back or
 * commit it), and is redacted from every error message.
 */
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { runChecked, type ProcessResult } from "./Process.ts";

export interface GitConfig {
  readonly workdir: string;
  /** Clone URL (the control plane's git proxy). */
  readonly cloneUrl: string;
  readonly baseBranch: string;
  /** The session branch the work is pushed to. */
  readonly branch: string;
  readonly authorName: string;
  readonly authorEmail: string;
  /** Session bearer for the git proxy; omit for unauthenticated remotes (tests). */
  readonly sessionToken?: string;
}

export class GitError extends Data.TaggedError("GitError")<{
  readonly operation: string;
  readonly message: string;
}> {}

export type PushResult =
  | { readonly pushed: false }
  | { readonly pushed: true; readonly headSha: string; readonly commits: number };

/** `Authorization` header value for the git proxy. */
export const basicAuthHeader = (token: string): string =>
  `Basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}`;

/** Commit message with `Co-authored-by` trailers after a blank line. */
export const commitMessage = (message: string, coAuthors: ReadonlyArray<string>): string => {
  const body = message.trim() || "Agent changes";
  const trailers = [...new Set(coAuthors.map((a) => a.trim()).filter((a) => a.length > 0))].map(
    (a) => `Co-authored-by: ${a}`,
  );
  return trailers.length === 0 ? `${body}\n` : `${body}\n\n${trailers.join("\n")}\n`;
};

/** A short, single-line commit subject derived from free text. */
export const commitSubject = (text: string, fallback = "Agent changes"): string => {
  const line = text
    .split("\n")
    .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
    .find((l) => l.length > 0);
  if (!line) return fallback;
  return line.length <= 72 ? line : `${line.slice(0, 71)}…`;
};

export interface GitWorkspace {
  readonly config: GitConfig;
  /** Run `git <args>` in the workdir (network auth added when `network`). */
  readonly git: (
    args: ReadonlyArray<string>,
    options?: { readonly network?: boolean; readonly cwd?: string },
  ) => Effect.Effect<ProcessResult, GitError>;
  /**
   * Bring the workdir to a clean checkout of `origin/<baseBranch>`: fetch +
   * hard reset if it is already a repository (pre-baked snapshot), else clone.
   * Also configures the commit author.
   */
  readonly prepare: Effect.Effect<void, GitError>;
  /**
   * Check out the session branch: reuse `origin/<branch>` when it exists
   * (follow-up session on the same issue), else branch off `origin/<baseBranch>`.
   */
  readonly checkoutBranch: Effect.Effect<{ readonly reused: boolean }, GitError>;
  /** Commit pending changes (if any) and push every unpushed commit. */
  readonly commitAndPush: (
    message: string,
    coAuthors: ReadonlyArray<string>,
  ) => Effect.Effect<PushResult, GitError>;
  readonly headSha: Effect.Effect<string, GitError>;
}

export const makeGitWorkspace = (config: GitConfig): GitWorkspace => {
  const secret = config.sessionToken;
  const redact = (text: string) => {
    if (!secret) return text;
    return text.split(secret).join("***").split(basicAuthHeader(secret)).join("Basic ***");
  };

  const git: GitWorkspace["git"] = (args, options = {}) => {
    const auth =
      options.network && secret ? ["-c", `http.extraHeader=Authorization: ${basicAuthHeader(secret)}`] : [];
    // `safe.directory=*`: a pre-baked repo may be owned by another uid.
    const argv = ["-c", "safe.directory=*", ...auth, ...args];
    return runChecked("git", argv, {
      cwd: options.cwd ?? config.workdir,
      display: `git ${args.join(" ")}`,
      env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/true", LC_ALL: "C" },
    }).pipe(
      Effect.mapError(
        (error) => new GitError({ operation: args[0] ?? "git", message: redact(error.message) }),
      ),
    );
  };

  const remoteBranchExists = (branch: string) =>
    git(["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`], { network: true }).pipe(
      Effect.as(true),
      Effect.catchIf(
        (e) => e.message.includes("exited with 2"),
        () => Effect.succeed(false),
      ),
    );

  const fetchBranch = (branch: string) =>
    git(["fetch", "--no-tags", "--prune", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      network: true,
    });

  const configureAuthor = Effect.gen(function* () {
    yield* git(["config", "user.name", config.authorName]);
    yield* git(["config", "user.email", config.authorEmail]);
  });

  const prepare = Effect.gen(function* () {
    const hasRepo = existsSync(join(config.workdir, ".git"));
    if (!hasRepo) {
      const empty = !existsSync(config.workdir) || readdirSync(config.workdir).length === 0;
      if (empty) {
        mkdirSync(dirname(config.workdir), { recursive: true });
        yield* git(["clone", "--no-tags", "--branch", config.baseBranch, config.cloneUrl, config.workdir], {
          network: true,
          cwd: dirname(config.workdir),
        });
      } else {
        // Files without a repository (e.g. pre-baked sources): adopt them.
        yield* git(["init", "-q"]);
        yield* git(["remote", "add", "origin", config.cloneUrl]);
      }
    } else {
      // A snapshot's origin may point anywhere (e.g. github.com) — always the proxy.
      yield* git(["remote", "set-url", "origin", config.cloneUrl]).pipe(
        Effect.catch(() => git(["remote", "add", "origin", config.cloneUrl])),
      );
    }
    yield* fetchBranch(config.baseBranch);
    yield* git(["checkout", "-q", "-f", "-B", config.baseBranch, `refs/remotes/origin/${config.baseBranch}`]);
    yield* git(["reset", "-q", "--hard", `refs/remotes/origin/${config.baseBranch}`]);
    yield* git(["clean", "-q", "-fd"]);
    yield* configureAuthor;
  }).pipe(Effect.withSpan("git.prepare"));

  const checkoutBranch = Effect.gen(function* () {
    const reused = yield* remoteBranchExists(config.branch);
    if (reused) {
      yield* fetchBranch(config.branch);
      yield* git(["checkout", "-q", "-B", config.branch, `refs/remotes/origin/${config.branch}`]);
    } else {
      yield* git(["checkout", "-q", "-B", config.branch, `refs/remotes/origin/${config.baseBranch}`]);
    }
    return { reused } as const;
  });

  const headSha = git(["rev-parse", "HEAD"]).pipe(Effect.map((r) => r.stdout.trim()));

  const revExists = (rev: string) =>
    git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );

  const commitAndPush = (message: string, coAuthors: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const status = yield* git(["status", "--porcelain"]);
      if (status.stdout.trim().length > 0) {
        yield* git(["add", "-A"]);
        yield* git(["commit", "-q", "--no-verify", "-m", commitMessage(message, coAuthors)]);
      }
      // Count everything not yet on the remote session branch (also covers
      // commits the agent made itself).
      const remoteRef = `refs/remotes/origin/${config.branch}`;
      const base = (yield* revExists(remoteRef)) ? remoteRef : `refs/remotes/origin/${config.baseBranch}`;
      const count = yield* git(["rev-list", "--count", `${base}..HEAD`]);
      const commits = Number.parseInt(count.stdout.trim(), 10) || 0;
      if (commits === 0) return { pushed: false } as const;
      yield* git(["push", "--porcelain", "origin", `HEAD:refs/heads/${config.branch}`], { network: true });
      const sha = yield* headSha;
      yield* git(["update-ref", remoteRef, sha]);
      return { pushed: true, headSha: sha, commits } as const;
    }).pipe(Effect.withSpan("git.commitAndPush"));

  return { config, git, prepare, checkoutBranch, commitAndPush, headSha };
};
