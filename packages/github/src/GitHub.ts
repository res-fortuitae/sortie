/** Repository access for the git proxy, user authorization and pull requests. */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type { OAuthGrant } from "@sortie/core";
import type { GitHubError } from "./Errors.ts";

export interface RepoCoordinates {
  readonly owner: string;
  readonly name: string;
}

export interface GitHubUser {
  readonly id: number;
  readonly login: string;
  readonly name?: string;
  /** `<id>+<login>@users.noreply.github.com` — safe for Co-authored-by. */
  readonly noreplyEmail: string;
}

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  /** GitHub's draft flag, when GitHub returned it. */
  readonly draft?: boolean;
  /** Set by `createPullRequest` when this call opened it (not a concurrent creator's). */
  readonly created?: boolean;
}

export class GitHub extends Context.Service<
  GitHub,
  {
    /** Repo-scoped installation token (contents+pull_requests write), cached until shortly before it expires. */
    readonly installationToken: (
      repo: RepoCoordinates,
    ) => Effect.Effect<{ readonly token: string; readonly expiresAt: number }, GitHubError>;
    /** The repository's current default branch, authenticated as this App's installation. */
    readonly defaultBranch: (repo: RepoCoordinates) => Effect.Effect<string, GitHubError>;
    /** GitHub App user authorization (user-to-server) URL. */
    readonly userAuthorizeUrl: (options: { readonly redirectUri: string; readonly state: string }) => string;
    readonly exchangeUserCode: (options: {
      readonly code: string;
      readonly redirectUri: string;
    }) => Effect.Effect<OAuthGrant, GitHubError>;
    /** Refresh tokens are single-use; callers must serialize per user. */
    readonly refreshUserToken: (refreshToken: string) => Effect.Effect<OAuthGrant, GitHubError>;
    readonly getAuthenticatedUser: (accessToken: string) => Effect.Effect<GitHubUser, GitHubError>;
    /**
     * The app bot identity used as git author when no user is linked. The
     * lookup is authenticated with the repo's installation token (the
     * unauthenticated 60/h limit is easily exhausted on shared egress IPs).
     */
    readonly botIdentity: (
      repo: RepoCoordinates,
    ) => Effect.Effect<{ readonly name: string; readonly email: string }, GitHubError>;
    readonly findOpenPullRequest: (
      token: string,
      options: RepoCoordinates & { readonly head: string },
    ) => Effect.Effect<Option.Option<PullRequest>, GitHubError>;
    readonly createPullRequest: (
      token: string,
      options: RepoCoordinates & {
        readonly head: string;
        readonly base: string;
        readonly title: string;
        readonly body: string;
        readonly draft: boolean;
      },
    ) => Effect.Effect<PullRequest, GitHubError>;
    /** `<gitUrl>/<owner>/<name>.git` — upstream for the git proxy. */
    readonly gitRemote: (repo: RepoCoordinates) => string;
  }
>()("GitHub") {}
