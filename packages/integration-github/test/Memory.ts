import { COMMENTS_PER_PAGE, GitHubApi, GitHubApiError, type CheckRunInput, type GitHubComment, type ReactionTarget } from "@sortie/github";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export const BOT_ID = 41898282;

export interface MemoryCheck extends CheckRunInput {
  readonly id: number;
}

/** A GitHub that remembers. `fail` may answer any operation with an error. */
export const memoryGitHub = () => {
  const state = {
    comments: new Array<GitHubComment & { readonly issue: number; readonly updatedAt: number }>(),
    reactions: new Array<ReactionTarget & { readonly content: string }>(),
    checks: new Array<MemoryCheck>(),
    pull: { headSha: "f".repeat(40), headRef: "feature", headRepositoryId: 100001 as number | null },
    calls: new Array<string>(),
    fail: (_operation: string): Effect.Effect<void, GitHubApiError> => Effect.void,
    nextId: 1,
  };
  const op = <A>(name: string, effect: Effect.Effect<A, GitHubApiError>) =>
    Effect.suspend(() => {
      state.calls.push(name);
      return state.fail(name);
    }).pipe(Effect.andThen(effect));

  const post = (issue: number, body: string, authorId = BOT_ID, authorLogin = "sortie[bot]") =>
    Clock.currentTimeMillis.pipe(
      Effect.map((updatedAt) => {
        const id = state.nextId++;
        const comment = { id, issue, url: `https://github.com/c/${id}`, body, authorId, authorLogin, updatedAt };
        state.comments.push(comment);
        return comment;
      }),
    );

  const layer = Layer.succeed(GitHubApi, {
    botUserId: () => op("botUserId", Effect.succeed(BOT_ID)),
    createComment: (_repo, issue, body) => op("createComment", post(issue, body)),
    updateComment: (_repo, id, body) =>
      op(
        "updateComment",
        Effect.gen(function* () {
          const i = state.comments.findIndex((comment) => comment.id === id);
          const found = state.comments[i];
          if (!found) return yield* new GitHubApiError({ operation: "updateComment", kind: "not_found", message: "gone" });
          const next = { ...found, body, updatedAt: yield* Clock.currentTimeMillis };
          state.comments[i] = next;
          return next;
        }),
      ),
    listComments: (_repo, issue, options) =>
      op(
        "listComments",
        Effect.sync(() =>
          state.comments
            .filter((c) => c.issue === issue && c.updatedAt >= (options.updatedSince ?? -Infinity))
            .slice((options.page - 1) * COMMENTS_PER_PAGE, options.page * COMMENTS_PER_PAGE),
        ),
      ),
    react: (_repo, target, content) => op("react", Effect.sync(() => void state.reactions.push({ ...target, content }))),
    getPullRequest: () => op("getPullRequest", Effect.sync(() => state.pull)),
    listCheckRuns: (_repo, headSha, name) =>
      op(
        "listCheckRuns",
        Effect.sync(() =>
          state.checks
            .filter((check) => check.headSha === headSha && check.name === name)
            .map((check) => ({ id: check.id, externalId: check.externalId, completed: check.conclusion !== null })),
        ),
      ),
    createCheckRun: (_repo, input) =>
      op(
        "createCheckRun",
        Effect.sync(() => {
          const check = { ...input, id: state.nextId++ };
          state.checks.push(check);
          return { id: check.id, externalId: check.externalId, completed: check.conclusion !== null };
        }),
      ),
    updateCheckRun: (_repo, id, input) =>
      op(
        "updateCheckRun",
        Effect.sync(() => {
          const i = state.checks.findIndex((check) => check.id === id);
          state.checks[i] = { ...state.checks[i]!, ...input };
          return { id, externalId: state.checks[i]!.externalId, completed: input.conclusion !== null };
        }),
      ),
  });
  return { state, layer, post };
};

export type MemoryGitHub = ReturnType<typeof memoryGitHub>;
