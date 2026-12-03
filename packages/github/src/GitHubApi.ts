/**
 * The REST operations of the GitHub App behind issue and pull request
 * conversations: comments, reactions, check runs. Each call is authenticated
 * with an installation token narrowed to one repository and to these
 * permissions (never `contents`).
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { GitHubError } from "./Errors.ts";

/** A repository as a webhook of the installation names it. */
export interface InstalledRepo {
  readonly installationId: number;
  readonly repositoryId: number;
  readonly owner: string;
  readonly name: string;
}

export interface GitHubComment {
  readonly id: number;
  readonly url: string;
  readonly body: string;
  /** `null`: the account is gone. */
  readonly authorId: number | null;
  readonly authorLogin: string | null;
}

export interface GitHubPullRequestInfo {
  readonly headSha: string;
  readonly headRef: string;
  /** `null`: the head repository is gone. */
  readonly headRepositoryId: number | null;
}

export type ReactionTarget =
  | { readonly _tag: "Issue"; readonly number: number }
  | { readonly _tag: "IssueComment"; readonly commentId: number }
  | { readonly _tag: "ReviewComment"; readonly commentId: number };

export type CheckConclusion = "success" | "failure" | "neutral" | "cancelled" | "timed_out" | "action_required";

export interface CheckRunInput {
  readonly name: string;
  readonly headSha: string;
  readonly externalId: string;
  /** `null`: in progress. */
  readonly conclusion: CheckConclusion | null;
  readonly output: { readonly title: string; readonly summary: string };
}

export interface CheckRun {
  readonly id: number;
  readonly externalId: string | null;
  readonly completed: boolean;
}

export class GitHubApi extends Context.Service<
  GitHubApi,
  {
    /** The App's own bot account: the author of everything it writes. */
    readonly botUserId: (repo: InstalledRepo) => Effect.Effect<number, GitHubError>;
    readonly createComment: (repo: InstalledRepo, issueNumber: number, body: string) => Effect.Effect<GitHubComment, GitHubError>;
    readonly updateComment: (repo: InstalledRepo, commentId: number, body: string) => Effect.Effect<GitHubComment, GitHubError>;
    /** One page (1-based, up to 100) of an issue's or pull request's comments, oldest first. */
    readonly listComments: (
      repo: InstalledRepo,
      issueNumber: number,
      options: { readonly page: number; readonly updatedSince?: number },
    ) => Effect.Effect<ReadonlyArray<GitHubComment>, GitHubError>;
    readonly react: (repo: InstalledRepo, target: ReactionTarget, content: "eyes" | "confused") => Effect.Effect<void, GitHubError>;
    readonly getPullRequest: (repo: InstalledRepo, number: number) => Effect.Effect<GitHubPullRequestInfo, GitHubError>;
    readonly listCheckRuns: (repo: InstalledRepo, headSha: string, name: string) => Effect.Effect<ReadonlyArray<CheckRun>, GitHubError>;
    readonly createCheckRun: (repo: InstalledRepo, input: CheckRunInput) => Effect.Effect<CheckRun, GitHubError>;
    readonly updateCheckRun: (
      repo: InstalledRepo,
      checkRunId: number,
      input: Pick<CheckRunInput, "conclusion" | "output">,
    ) => Effect.Effect<CheckRun, GitHubError>;
  }
>()("@sortie/github/GitHubApi") {}
