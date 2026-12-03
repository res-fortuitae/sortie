/** Opening the session branch's pull request, whoever's token that takes. */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RepoRef } from "../Domain.ts";
import type { PullRequestRef } from "../Handoff.ts";

export class PullRequestFailed extends Schema.TaggedError<PullRequestFailed>()("PullRequestFailed", {
  message: Schema.String,
  retryable: Schema.Boolean,
  /** A rate limit: how long to wait. */
  retryAfterMs: Schema.optionalKey(Schema.Finite),
}) {}

export interface EnsurePullRequest {
  readonly repo: RepoRef;
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
  readonly source: string;
  readonly tenantId: string;
  /** Opens as this user when they linked GitHub, else as the app. */
  readonly requesterId: string;
}

export class PullRequests extends Context.Service<
  PullRequests,
  {
    /** The open pull request of the branch, created if there is none. */
    readonly ensure: (options: EnsurePullRequest) => Effect.Effect<PullRequestRef, PullRequestFailed>;
  }
>()("@sortie/core/PullRequests") {}
