import { IntegrationError, sessionKey, TriggerAllowlist } from "@sortie/core";
import type { InboundEvent, Integration, Reporter, ReporterContext, SessionEvent, SessionEventBody, SessionKey, SessionStarted } from "@sortie/core";
import { clampEvent } from "@sortie/core/EventLimits";
import { COMMENTS_PER_PAGE, GitHubApi, type GitHubError } from "@sortie/github";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type { GitHubTriggerSettings } from "./Config.ts";
import { safeMarkdown } from "./Markdown.ts";
import {
  answerMarker,
  answerOf,
  applyEvent,
  checkOutcome,
  isRepeat,
  isStatusComment,
  parseStatus,
  renderStatus,
  startingState,
  type CheckOutcome,
  type StatusState,
} from "./Status.ts";
import { isFork, Meta, reactionTarget, repoOf, toEvents, toTrigger, type Head, type Trigger } from "./Trigger.ts";
import { renderUntrusted } from "./Untrusted.ts";
import { decodeWebhook, DELIVERY_HEADER, EVENT_HEADER, SOURCE, verifySignature } from "./Webhook.ts";

export class GitHubIntegration extends Context.Service<GitHubIntegration, Integration>()("GitHubIntegration") {}

/** GitHub wants its answer in 10 seconds; these add up to less. */
export const PULL_REQUEST_LOOKUP_TIMEOUT = "3 seconds";
export const REFUSAL_TIMEOUT = "2 seconds";
export const ACKNOWLEDGE_TIMEOUT = "4 seconds";
export const CONTEXT_TIMEOUT = "8 seconds";
/** Progress is shown at most this often. */
export const PROGRESS_INTERVAL_MS = 15_000;
export const CHECK_NAME = "Sortie";
/** How a comment, an issue or a pull request names its agent. */
export const USAGE =
  "Comment `/sortie <agent> <what to do>`, with the agent's name as the first word, or add an `agent:<name>` label.";
export const FORK_REFUSAL = "Sortie does not run on pull requests from forks.";
export const LOOKUP_REFUSAL = "Sortie could not check where this pull request comes from, so it did not start. Try again.";

const MAX_COMMENT_PAGES = 10;
const CONTEXT_COMMENTS = 20;
/** The event's clock and GitHub's may differ. */
const CLOCK_SKEW_MS = 5 * 60_000;

const toIntegrationError = (error: GitHubError): IntegrationError => {
  return new IntegrationError({
    integration: SOURCE,
    message: `${error.operation}: ${error.message}`,
    // A refused token is minted anew.
    retryable: error.retryable || error.kind === "unauthorized",
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
    ...(error.kind === "not_found" ? { gone: true } : {}),
  });
};

/** The status comment as this isolate last wrote it. */
interface Sticky {
  readonly commentId: number;
  readonly state: StatusState;
  /** Epoch ms of the last write. */
  readonly writtenAt: number;
}

const decodeMeta = (meta: Readonly<Record<string, string>>) =>
  Schema.decodeUnknownEffect(Meta)(meta).pipe(
    Effect.mapError(
      (error) => new IntegrationError({ integration: SOURCE, message: `bad session meta: ${error.message}`, retryable: false }),
    ),
  );

const isTerminal = (body: SessionEventBody) => body._tag === "Completed" || body._tag === "Failed" || body._tag === "Stopped";
const isProgress = (body: SessionEventBody) => body._tag === "Thought" || body._tag === "Action";

export const layerGitHubIntegration = (
  settings: GitHubTriggerSettings,
): Layer.Layer<GitHubIntegration, never, GitHubApi | TriggerAllowlist> =>
  Layer.effect(
    GitHubIntegration,
    Effect.gen(function* () {
      const api = yield* GitHubApi;
      const allowlist = yield* TriggerAllowlist;
      const stickies = yield* Ref.make<ReadonlyMap<SessionKey, Sticky>>(new Map());
      const secret = () => Redacted.value(settings.webhookSecret);

      const remember = (key: SessionKey, sticky: Sticky) => Ref.update(stickies, (all) => new Map(all).set(key, sticky));
      const forget = (key: SessionKey) => Ref.update(stickies, (all) => new Map([...all].filter(([other]) => other !== key)));

      // ── status comment ──

      /** Every comment the App itself wrote in the thread, oldest first. */
      const findOwn = <A>(meta: Meta, updatedSince: number | undefined, pick: (body: string, id: number) => Option.Option<A>) =>
        Effect.gen(function* () {
          const repo = repoOf(meta);
          const botId = yield* api.botUserId(repo);
          for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
            const comments = yield* api.listComments(repo, meta.number, {
              page,
              ...(updatedSince === undefined ? {} : { updatedSince }),
            });
            for (const comment of comments) {
              const found = comment.authorId === botId ? pick(comment.body, comment.id) : Option.none<A>();
              if (Option.isSome(found)) return found;
            }
            if (comments.length < COMMENTS_PER_PAGE) break;
          }
          return Option.none<A>();
        });

      const findSticky = (key: SessionKey, meta: Meta) =>
        findOwn(meta, undefined, (body, commentId) =>
          Option.map(parseStatus(key, body), (state): Sticky => ({ commentId, state, writtenAt: 0 })),
        );

      const createSticky = (key: SessionKey, meta: Meta, state: StatusState) =>
        Effect.gen(function* () {
          const comment = yield* api.createComment(repoOf(meta), meta.number, renderStatus(key, state));
          return { commentId: comment.id, state, writtenAt: yield* Clock.currentTimeMillis } satisfies Sticky;
        });

      const writeSticky = (key: SessionKey, meta: Meta, commentId: number, state: StatusState) =>
        api.updateComment(repoOf(meta), commentId, renderStatus(key, state)).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.map((writtenAt): Sticky => ({ commentId, state, writtenAt })),
          // Someone deleted it: post it again.
          Effect.catchIf(
            (error) => error.kind === "not_found",
            () => createSticky(key, meta, state),
          ),
        );

      const loadSticky = (key: SessionKey, meta: Meta) =>
        Ref.get(stickies).pipe(
          Effect.flatMap((all) => {
            const known = all.get(key);
            return known === undefined ? findSticky(key, meta) : Effect.succeed(Option.some(known));
          }),
        );

      const setStatus = (key: SessionKey, meta: Meta, change: (state: StatusState) => StatusState) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const current = yield* loadSticky(key, meta);
          const sticky = yield* Option.match(current, {
            onNone: () => createSticky(key, meta, change(startingState(undefined, now))),
            onSome: ({ commentId, state }) => writeSticky(key, meta, commentId, change(state)),
          });
          yield* remember(key, sticky);
        });

      // ── check runs ──

      const startCheck = (key: SessionKey, meta: Meta, agent: string | undefined) =>
        meta.headSha === undefined
          ? Effect.void
          : api
              .createCheckRun(repoOf(meta), {
                name: CHECK_NAME,
                headSha: meta.headSha,
                externalId: key,
                conclusion: null,
                output: { title: "Working", summary: agent === undefined ? "Sortie is working." : `Agent \`${agent}\` is working.` },
              })
              .pipe(Effect.asVoid);

      const finishCheck = (key: SessionKey, meta: Meta, outcome: CheckOutcome) =>
        Effect.gen(function* () {
          const repo = repoOf(meta);
          const result = { conclusion: outcome.conclusion, output: { title: outcome.title, summary: outcome.summary } };
          const shas = new Set([meta.headSha, outcome.pushedSha].filter((sha) => sha !== undefined && sha !== null));
          yield* Effect.forEach(
            shas,
            (headSha) =>
              Effect.gen(function* () {
                const own = (yield* api.listCheckRuns(repo, headSha, CHECK_NAME)).filter((check) => check.externalId === key);
                const open = own.filter((check) => !check.completed);
                if (open.length > 0) {
                  return yield* Effect.forEach(open, (check) => api.updateCheckRun(repo, check.id, result), { discard: true });
                }
                // Completed already: a redelivery.
                if (own.length > 0) return;
                yield* api.createCheckRun(repo, { name: CHECK_NAME, headSha, externalId: key, ...result });
              }),
            { discard: true },
          );
        });

      // ── outbound ──

      const answerOnce = (key: SessionKey, meta: Meta, event: { readonly seq: number; readonly at: number }, text: string) =>
        Effect.gen(function* () {
          const marker = answerMarker(key, event.seq, event.at);
          const posted = yield* findOwn(meta, event.at - CLOCK_SKEW_MS, (body, id) =>
            body.startsWith(marker) ? Option.some(id) : Option.none(),
          );
          if (Option.isNone(posted)) yield* api.createComment(repoOf(meta), meta.number, `${marker}\n${safeMarkdown(text)}`);
        });

      const deliver = (event: SessionEvent, context: ReporterContext): Effect.Effect<void, IntegrationError> =>
        Effect.gen(function* () {
          const meta = yield* decodeMeta(context.meta);
          const key = event.sessionKey;
          if (event.body._tag === "McpCall") return;
          if (isProgress(event.body)) {
            const shown = (yield* Ref.get(stickies)).get(key);
            const now = yield* Clock.currentTimeMillis;
            if (shown !== undefined && now - shown.writtenAt < PROGRESS_INTERVAL_MS && shown.state.phase === "working") return;
          }
          yield* Effect.gen(function* () {
            const answer = answerOf(event.body);
            if (Option.isSome(answer)) yield* answerOnce(key, meta, event, answer.value);
            yield* setStatus(key, meta, (state) => (isRepeat(state, event) ? state : applyEvent(state, event)));
            const outcome = checkOutcome(event.body);
            if (Option.isSome(outcome)) yield* finishCheck(key, meta, outcome.value);
            if (isTerminal(event.body)) yield* forget(key);
          }).pipe(Effect.mapError(toIntegrationError));
        });

      /** Outside the event stream (a session that never started): no sequence to dedupe on. */
      const reporter = (context: ReporterContext): Reporter => {
        const key = sessionKey(context);
        const run = (f: (meta: Meta) => Effect.Effect<void, GitHubError>) =>
          decodeMeta(context.meta).pipe(Effect.flatMap((meta) => f(meta).pipe(Effect.mapError(toIntegrationError))));
        const show = (body: SessionEventBody) => (meta: Meta) =>
          setStatus(key, meta, (state) => applyEvent(state, { seq: state.seq, at: state.at, body }));
        const comment = (meta: Meta, text: string) => api.createComment(repoOf(meta), meta.number, safeMarkdown(text)).pipe(Effect.asVoid);
        return {
          thought: (text, options) => run(show({ _tag: "Thought", text, ephemeral: options?.ephemeral ?? false })),
          action: (tool, parameter) => run(show({ _tag: "Action", tool, parameter })),
          response: (text) => run((meta) => comment(meta, text)),
          error: (text) =>
            run((meta) =>
              comment(meta, text).pipe(
                Effect.andThen(setStatus(key, meta, (state) => ({ ...state, phase: "failed", note: "See the comment below." }))),
                Effect.andThen(
                  finishCheck(key, meta, { conclusion: "failure", title: "Failed", summary: safeMarkdown(text), pushedSha: null }),
                ),
                Effect.andThen(forget(key)),
              ),
            ),
          requestAuth: (prompt) =>
            run((meta) => {
              const body: SessionEventBody = {
                _tag: "AuthRequired",
                url: prompt.url,
                providerName: prompt.providerName,
                text: prompt.body,
              };
              return comment(meta, Option.getOrElse(answerOf(body), () => prompt.body)).pipe(Effect.andThen(show(body)(meta)));
            }),
          addLink: (item) => run(show({ _tag: "Link", ...item })),
        };
      };

      const acknowledge = (event: SessionStarted): Effect.Effect<void, IntegrationError> =>
        Effect.gen(function* () {
          const meta = yield* decodeMeta(event.meta);
          const key = sessionKey(event);
          const now = yield* Clock.currentTimeMillis;
          const state = startingState(event.hints.agent, now);
          const sticky = findSticky(key, meta).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => createSticky(key, meta, state),
                onSome: ({ commentId }) => writeSticky(key, meta, commentId, state),
              }),
            ),
          );
          const [, , shown] = yield* Effect.all(
            [
              Effect.result(api.react(repoOf(meta), reactionTarget(meta), "eyes")),
              Effect.result(startCheck(key, meta, event.hints.agent)),
              Effect.result(sticky),
            ],
            { concurrency: "unbounded" },
          );
          if (shown._tag === "Failure") return yield* toIntegrationError(shown.failure);
        }).pipe(
          Effect.timeoutOrElse({
            duration: ACKNOWLEDGE_TIMEOUT,
            orElse: () => Effect.fail(new IntegrationError({ integration: SOURCE, message: "acknowledge timed out", retryable: true })),
          }),
        );

      // ── inbound ──

      const refuse = (trigger: Trigger, text: string): Effect.Effect<ReadonlyArray<InboundEvent>> =>
        api.createComment(trigger.repo, trigger.thread.number, text).pipe(
          Effect.timeout(REFUSAL_TIMEOUT),
          Effect.catchCause((cause) => Effect.logWarning("could not post a refusal", cause)),
          Effect.as([]),
        );

      /** The head of the pull request a run was asked for; looked up when the payload lacks it. */
      const headOf = (trigger: Trigger): Effect.Effect<Option.Option<Head>, "unknown"> => {
        if (trigger.thread.kind === "issue") return Effect.succeedNone;
        if (trigger.thread.head !== undefined) return Effect.succeedSome(trigger.thread.head);
        return api.getPullRequest(trigger.repo, trigger.thread.number).pipe(
          Effect.timeout(PULL_REQUEST_LOOKUP_TIMEOUT),
          Effect.tapError((error) => Effect.logWarning("could not look up the pull request", error)),
          Effect.map((pull) => Option.some({ sha: pull.headSha, ref: pull.headRef, repositoryId: pull.headRepositoryId })),
          Effect.mapError(() => "unknown" as const),
        );
      };

      const eventsOf = (trigger: Trigger): Effect.Effect<ReadonlyArray<InboundEvent>> => {
        if (trigger.command._tag === "Ignore" || trigger.viaApp) return Effect.succeed([]);
        return allowlist.check(trigger.actor).pipe(
          Effect.matchEffect({
            onFailure: (refusal) =>
              // Silent on GitHub: a stranger must not be able to make the App write.
              Effect.logWarning(`github trigger by ${refusal.userId} refused: ${refusal.reason}`).pipe(
                Effect.as<ReadonlyArray<InboundEvent>>([]),
              ),
            onSuccess: () =>
              trigger.command._tag !== "Run"
                ? Effect.succeed(toEvents(trigger, undefined))
                : headOf(trigger).pipe(
                    Effect.matchEffect({
                      onFailure: () => refuse(trigger, LOOKUP_REFUSAL),
                      onSuccess: (head) =>
                        Option.exists(head, (value) => isFork(trigger, value))
                          ? refuse(trigger, FORK_REFUSAL)
                          : Effect.succeed(toEvents(trigger, Option.getOrUndefined(head))),
                    }),
                  ),
          }),
        );
      };

      /** Adds the thread's latest comments to the context, as data. */
      const enrich = (event: SessionStarted): Effect.Effect<SessionStarted> =>
        Effect.gen(function* () {
          const meta = yield* decodeMeta(event.meta);
          const total = meta.commentCount ?? 0;
          if (total === 0) return event;
          const page = Math.ceil(total / COMMENTS_PER_PAGE);
          const comments = yield* api.listComments(repoOf(meta), meta.number, { page });
          const recent = comments
            .filter((comment) => !isStatusComment(comment.body) && (meta.review === "true" || comment.id !== meta.commentId))
            .slice(-CONTEXT_COMMENTS)
            .map((comment) => ({ source: "comment", author: comment.authorLogin, text: comment.body }));
          const context = [event.task.context ?? "", renderUntrusted(recent)].filter((part) => part !== "").join("\n\n");
          return context === "" ? event : { ...event, task: { ...event.task, context } };
        }).pipe(
          Effect.timeout(CONTEXT_TIMEOUT),
          Effect.catchCause((cause) => Effect.logWarning("could not read the thread's comments", cause).pipe(Effect.as(event))),
        );

      return GitHubIntegration.of({
        id: SOURCE,
        usage: USAGE,
        decode: (request) =>
          decodeWebhook(secret(), request).pipe(
            Effect.flatMap((webhook) =>
              Option.match(Option.flatMap(webhook, toTrigger), { onNone: () => Effect.succeed([]), onSome: eventsOf }),
            ),
            Effect.map((events) => events.map(clampEvent)),
          ),
        respond: (request) =>
          request.headers.get(EVENT_HEADER) === "ping"
            ? verifySignature(secret(), request).pipe(
                Effect.as({ status: 200, contentType: "application/json", body: JSON.stringify({ pong: true }) }),
              )
            : Effect.succeed(null),
        deliveryId: (request) => request.headers.get(DELIVERY_HEADER) ?? undefined,
        acknowledge,
        enrich,
        reporter,
        deliver,
      });
    }),
  );
