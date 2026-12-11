/**
 * The bridge between Board, the durable coordinator, and Sortie. Every step is safe to repeat: state and effects
 * are persisted together (Store), effects are at-least-once with deterministic keys, and each pass reconciles
 * from persisted state rather than trusting process memory or callback delivery.
 */
import { type SessionView, isTerminalStatus } from "@sortie/client";
import {
  answerOf, type AssignmentObservation, type Candidate, type Dispatch, type Event, type FeatureState, isFinished, normalizeHandoff,
  latestAttempt, ownerHold, planSteps, RECLASSIFIED_CODES, type PublicationCheck, publishedIdentity, renderStatus, runtimeFailure, startFeature, statusOf, type TaskResult, transition,
} from "@sortie/coordinator";
import { makeConversation, parseCommand } from "./Conversation.ts";
import type { Board, MessageView } from "@vercel/board";
import { BoardError } from "@vercel/board";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import type { BoardConfig } from "./Config.ts";
import { type GitHubFailure, type GitHubPort, type PullRequestObservation } from "./GitHub.ts";
import { isOwnerMessage } from "./Identity.ts";
import type { DeliveryChannel, FeatureLink, Links, Observation, SlackThread } from "./Links.ts";
import { clip, dispatchPrompt, followUpPrompt, inspects, kindOf, policyFor, requiredAgents, sortieAgent } from "./Prompt.ts";
import { redactSecrets } from "./Redact.ts";
import { SortieFailure, type SortiePort } from "./Sortie.ts";
import type { ClaimedEffect, Store } from "./Store.ts";
import { claimToken, mintBearer } from "./Tokens.ts";

export class BoardCallFailed extends Schema.TaggedError<BoardCallFailed>()("BoardCallFailed", {
  operation: Schema.String,
  code: Schema.String,
  status: Schema.Number,
}) {}

export class SlackPostFailed extends Schema.TaggedError<SlackPostFailed>()("SlackPostFailed", {
  code: Schema.String,
  /** Seconds from Slack's Retry-After on a 429. */
  retryAfter: Schema.optionalKey(Schema.Number),
}) {}

/** Slack errors that will not succeed on retry: delivery is recorded as failed and reported, never looped on. */
const PERMANENT_SLACK = new Set([
  "channel_not_found", "not_in_channel", "is_archived", "channel_is_archived", "invalid_auth", "not_authed", "token_revoked",
  "token_expired", "account_inactive", "missing_scope", "msg_too_long", "no_text", "restricted_action", "invalid_blocks",
  "thread_not_found", "cannot_reply_to_message", "access_denied", "team_access_not_granted", "ekm_access_denied", "invalid_arguments",
]);

export type DeliveryFailure = { readonly permanent: boolean; readonly code: string; readonly retryAfter?: number };

export const classifySlack = (failure: SlackPostFailed): DeliveryFailure =>
  failure.code === "rate_limited" ? { permanent: false, code: failure.code, ...(failure.retryAfter === undefined ? {} : { retryAfter: failure.retryAfter }) }
    : { permanent: PERMANENT_SLACK.has(failure.code) || /^http_4(?!08|29)\d\d$/.test(failure.code), code: failure.code };

export const classifyBoard = (failure: BoardCallFailed): DeliveryFailure =>
  ({ permanent: failure.status >= 400 && failure.status < 500 && ![408, 409, 429].includes(failure.status), code: `${failure.operation}:${failure.code}` });

/** Bounded: after this many attempts a delivery is a recorded failure. */
export const MAX_DELIVERY_ATTEMPTS = 8;

export class FeatureMissing extends Schema.TaggedError<FeatureMissing>()("FeatureMissing", { featureId: Schema.String }) {}

export type SlackPost = (thread: SlackThread, text: string) => Effect.Effect<void, SlackPostFailed>;

/** One pinned Slack status message per feature: posted once (its `ts` kept), then edited in place. */
export interface SlackStatus {
  readonly post: (thread: SlackThread, text: string) => Effect.Effect<string, SlackPostFailed>;
  readonly update: (thread: SlackThread, ts: string, text: string) => Effect.Effect<void, SlackPostFailed>;
}

export type EngineConfig = Pick<BoardConfig,
  "listenerSecret" | "publicUrl" | "ownerActor" | "ownerActors" | "defaultRepository" | "intakeChannel"
  | "maxActiveSessions" | "maxDispatchesPerDay" | "handoffFenceDepth" | "researchHugoAgent" | "researchPlannerAgent" | "fixedReviewGates">
  & Partial<Pick<BoardConfig, "reevaluateLegacy" | "dispatch">>;

export interface EngineDeps {
  readonly config: EngineConfig;
  readonly store: Store;
  readonly links: Links;
  /** The in-process Board handle. Its writes are the bridge's own, never the owner's. */
  readonly board: Board;
  readonly sortie: SortiePort;
  readonly slack: SlackPost | null;
  /** Pinned, edited-in-place status in the feature's Slack thread; null: Slack gets transition notes only. */
  readonly slackStatus?: SlackStatus | null;
  /**
   * GitHub's own view of a feature's pull request. Without it nothing can be verified, so verification approvals
   * are turned into a visible block and finished features are never completed on Board: it fails closed.
   */
  readonly github?: GitHubPort | null;
  readonly now: () => number;
}

/** What GitHub says about a candidate right now, compared with what the coordinator holds. */
export type Verification =
  | { readonly tag: "verified" }
  /** Not decidable yet (GitHub briefly unavailable): try again on a later pass. */
  | { readonly tag: "waiting"; readonly reason: string }
  /** The head moved; the new head was submitted as CandidateChanged. */
  | { readonly tag: "moved"; readonly headSha: string }
  /** Cannot be verified: `code` says whose it is (operator for credentials, owner for a closed PR or a fork). */
  | { readonly tag: "blocked"; readonly summary: string; readonly code: string };

/** Profile the bridge writes as on Board. Public-facing name: Board. */
export const BRIDGE_PROFILE = "board";
const LEASE_SECONDS = 600;
const IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60_000;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const SHA = /^[a-f0-9]{40,64}$/i;
/** How long a verification may wait on unfinished CI before the owner is asked. */
/** Finished PRs are re-observed this often; unfinished features on every pass. */
const REVIEWED_WATCH_INTERVAL_MS = 10 * 60_000;
const WATCH_BUDGET = 40;
/** Bounds so one slow feature or API cannot hold the pass. */
const FEATURE_TIMEOUT = "60 seconds";
const EFFECT_TIMEOUT = "90 seconds";
const RECOVERY_INTERVAL_MS = 10 * 60_000;
const BUSY = new Set(["queued", "starting", "running", "stopping"]);
const TERMINAL = new Set(["completed", "failed", "stopped"]);
/** How long a pushed implementation may wait for its pull request to appear before it settles without one. */
const PULL_WAIT_MS = 10 * 60_000;
/** Status edits are coalesced: at most one per feature per this interval unless the headline changes. */
const STATUS_MIN_INTERVAL_MS = 15_000;
export const DRAIN_INTAKE = "Board is draining for maintenance: new requests are not started right now. This request is kept as written and starts once dispatch is turned back on. Nothing was run.";
/** Added to every status while the kill switch is on. */
export const DRAIN_STATUS = "Dispatch is paused (drain): sessions already running finish and report; no new session starts until it is turned back on.";

export const PENDING_QUESTION = "Which repository should Board work in? Reply in this thread with repo=owner/name (for example repo=acme/web). Your original request is kept as written. Say status for progress, or cancel to call it off.";

export const featureIdFor = (taskId: string) => `bd-${createHash("sha256").update(taskId).digest("hex").slice(0, 32)}`;

const boardCall = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, BoardCallFailed> =>
  Effect.tryPromise({
    try: run,
    catch: (error) => error instanceof BoardError
      ? new BoardCallFailed({ operation, code: error.code, status: error.status })
      : new BoardCallFailed({ operation, code: "unexpected", status: 0 }),
  });

const quietly = <A, E>(what: string, effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.asVoid, Effect.catchCause((cause) => Effect.logWarning(what, cause)));

export const makeEngine = (deps: EngineDeps) => {
  const { config, store, links, board, sortie } = deps;
  const bridge = board.as(BRIDGE_PROFILE);
  const deployed = { agents: null as ReadonlySet<string> | null, capabilities: new Set<string>(), checkedAt: 0, missing: [] as readonly string[] };
  const pullWaitingSince = new Map<string, number>();
  /** No-change write turns whose publication check GitHub could not answer yet (bounded like a late PR). */
  const publicationWaitingSince = new Map<string, number>();
  const publicationCheckedAt = new Map<string, number>();
  const statusSentAt = new Map<string, { at: number; headline: string }>();
  const github = deps.github ?? null;
  const recoveryCheckedAt = new Map<string, number>();
  const extraPasses: ((workerId: string) => Effect.Effect<unknown, unknown>)[] = [];
  const watchedAt = new Map<string, number>();
  const finishedPulls = new Set<string>();

  /** Optimistic transition with bounded retry on version conflicts. */
  const submit = Effect.fn("submit")(function* (featureId: string, event: Event) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const state = yield* store.loadFeature(featureId);
      if (state === null) return yield* new FeatureMissing({ featureId });
      const next = transition(state, event);
      if (next.state === state && next.effects.length === 0) return state;
      const saved = yield* store.updateFeature(state.version, next).pipe(
        Effect.as(true),
        Effect.catchTag("StoreConflict", (conflict) => conflict.reason === "stale_version" ? Effect.succeed(false) : Effect.fail(conflict)),
      );
      if (saved) return next.state;
    }
    return yield* Effect.die(new Error("feature transition kept conflicting"));
  });

  // ---- readiness -------------------------------------------------------------------------------------------

  /** Fail closed: no intake or dispatch until every workflow agent is deployed in Sortie. */
  const checkAgents = Effect.gen(function* () {
    const names = yield* sortie.agents;
    const available = new Set(names);
    deployed.agents = available;
    deployed.checkedAt = deps.now();
    // Capabilities fail closed: a server that does not name one is never asked to use it.
    if (sortie.capabilities !== undefined) {
      const capabilities = yield* sortie.capabilities.pipe(Effect.orElseSucceed(() => [] as readonly string[]));
      deployed.capabilities = new Set(capabilities);
    }
    deployed.missing = requiredAgents(config).filter((name) => !available.has(name));
    if (deployed.missing.length > 0) yield* Effect.logWarning(`Sortie is missing workflow agents: ${deployed.missing.join(", ")}`);
    return deployed.missing;
  });
  const ready = () => deployed.agents !== null && deployed.missing.length === 0;
  const checked = () => deployed.agents !== null;

  // ---- intake ----------------------------------------------------------------------------------------------

  const holdForOwner = Effect.fn("holdForOwner")(function* (taskId: string, reason: string) {
    const claim = yield* boardCall("claim", () => bridge.tasks.claim(taskId, { token: claimToken(config.listenerSecret, taskId), lease: LEASE_SECONDS }));
    yield* boardCall("block", () => claim.block(clip(reason, 900), { kind: "needs_input" }));
  });

  /**
   * Start listening to a held request's Board thread. The cursor is the thread's last message now, so earlier text is
   * never replayed as an answer; the question is posted once (idempotent id) so the owner sees what to reply.
   */
  const registerPending = Effect.fn("registerPending")(function* (taskId: string) {
    if ((yield* links.pendingCursor(taskId)) === null) {
      const thread = yield* boardCall("thread", () => bridge.thread(taskId, { limit: 100 }));
      yield* links.holdPending(taskId, thread.replies.at(-1)?.id ?? thread.message.id);
    }
  });

  const askRepository = (taskId: string) =>
    boardCall("reply", () => bridge.reply(taskId, { id: `pending-question:${taskId}`, text: PENDING_QUESTION }));

  const claimOrRenew = Effect.fn("claimOrRenew")(function* (task: MessageView) {
    const token = claimToken(config.listenerSecret, task.id);
    const info = task.task!;
    if (info.state === "claimed") {
      const renewed = yield* boardCall("renew", () => bridge.tasks.held(task.id, { epoch: info.epoch, token }).renew(LEASE_SECONDS)).pipe(Effect.option);
      if (renewed._tag === "Some") return renewed.value;
    }
    return yield* boardCall("claim", () => bridge.tasks.claim(task.id, { token, lease: LEASE_SECONDS }));
  });

  const draining = () => config.dispatch === "drain";

  /** Re-entrant: a crash between linking and inserting the feature is finished by the next call. */
  const begin = Effect.fn("begin")(function* (task: MessageView, request: string, repository: string, slack: SlackThread | null) {
    const featureId = featureIdFor(task.id);
    if (draining()) {
      // The kill switch: nothing new starts. The request stays in intake and starts once dispatch is on again.
      yield* boardCall("reply", () => bridge.reply(task.id, { id: `drain:${featureId}`, text: DRAIN_INTAKE }));
      return featureId;
    }
    yield* claimOrRenew(task);
    yield* links.link(featureId, task.id, slack);
    const created = startFeature({ id: featureId, owner: config.ownerActor, repository, request: clip(request, 20_000), policy: policyFor(config, deployed.agents), at: deps.now() });
    yield* store.insertFeature(created).pipe(
      Effect.catchTag("StoreConflict", (conflict) => conflict.reason === "duplicate_feature" ? Effect.void : Effect.fail(conflict)),
    );
    yield* boardCall("reply", () => bridge.reply(task.id, { id: `intake:${featureId}`, text: `Board accepted this feature for ${repository}. Progress and questions will appear in this thread. Nothing is merged or deployed without you.` }));
    return featureId;
  });

  /** One ready task in the intake channel: start it only on verified owner instructions. */
  const considerTask = Effect.fn("considerTask")(function* (task: MessageView) {
    if (task.task === undefined) return;
    const linked = yield* links.byTask(task.id);
    if (linked !== null && (yield* store.loadFeature(linked.featureId)) !== null) return;
    const ownerAuthored = isOwnerMessage(config.ownerActors, task) && config.ownerActors.has(task.task.by) && config.ownerActors.has(task.task.owner);
    const trusted = ownerAuthored ? null : yield* links.intake(task.id);
    if (!ownerAuthored && trusted === null) return; // Not the owner's words: never instructions.
    const label = task.labels["repo"];
    const repository = label ?? trusted?.repository ?? config.defaultRepository;
    if (repository === null || repository === undefined || !REPOSITORY.test(repository)) {
      // Listening starts before the hold, so a crash in between leaves a held request that is still answered.
      yield* registerPending(task.id);
      yield* holdForOwner(task.id, "Which repository should Board work in? Reply in this thread with repo=owner/name, or say cancel.");
      yield* askRepository(task.id);
      return;
    }
    yield* begin(task, trusted?.request ?? task.text, repository, trusted?.slack ?? null);
  });

  /** Links left without a feature (crash inside `begin`): the task is claimed, so intake listing never sees it again. */
  const recoverOrphans = Effect.gen(function* () {
    for (const orphan of yield* links.orphans) {
      yield* quietly(`orphan ${orphan.featureId}`, Effect.gen(function* () {
        const thread = yield* boardCall("thread", () => bridge.thread(orphan.taskId, { limit: 1 }));
        const state = thread.message.task?.state;
        if (thread.message.deleted || state === undefined || state === "canceled" || state === "completed") return;
        yield* considerTask(thread.message);
      }));
    }
  });

  /**
   * Held requests Board is not listening to yet: rows from before pending replies were read, or a crash between the
   * hold and the record. Only requests Board would have started (owner-authored or trusted intake) count.
   */
  const sweepHeld = Effect.gen(function* () {
    let after: string | undefined;
    for (let page = 0; page < 4; page++) {
      const listed = yield* boardCall("tasks.list", () => bridge.tasks.list({ channel: config.intakeChannel, state: "blocked", limit: 50, ...(after === undefined ? {} : { after }) }));
      for (const { message } of listed.tasks) {
        yield* quietly(`held ${message.id}`, Effect.gen(function* () {
          if (message.task === undefined || (yield* links.byTask(message.id)) !== null || (yield* links.pendingCursor(message.id)) !== null) return;
          const ownerAuthored = isOwnerMessage(config.ownerActors, message) && config.ownerActors.has(message.task.by) && config.ownerActors.has(message.task.owner);
          if (!ownerAuthored && (yield* links.intake(message.id)) === null) return;
          yield* registerPending(message.id);
          yield* askRepository(message.id);
        }));
      }
      if (listed.tasks.length < 50 || listed.cursor === after) return;
      after = listed.cursor;
    }
  });

  /**
   * Owner replies on a held request's Board thread, answered through the same conversation core as Slack and Linear:
   * a repository selection starts the same request with its original wording; cancel and status are answered.
   */
  const pendingThread = Effect.fn("pendingThread")(function* (taskId: string, cursor: string) {
    const link = yield* links.byTask(taskId);
    if (link !== null && (yield* store.loadFeature(link.featureId)) !== null) {
      // Started: the feature's Board conversation continues from this cursor.
      yield* links.resolvePending(taskId);
      return;
    }
    const thread = yield* boardCall("thread", () => bridge.thread(taskId, { limit: 100 }));
    const state = thread.message.task?.state;
    if (thread.message.deleted || state === undefined || state === "canceled" || state === "completed") {
      yield* links.resolvePending(taskId);
      return;
    }
    const later = yield* repliesAfter(taskId, cursor, thread);
    if (later === null) {
      yield* Effect.logWarning(`pending cursor of ${taskId} can no longer be read; skipping to the latest message`);
      yield* links.setPendingCursor(taskId, thread.replies.at(-1)?.id ?? thread.message.id);
      return;
    }
    for (const reply of ownerOnly(later)) {
      const outcome = yield* boardMessage(taskId, reply.id, reply.text, "pending");
      yield* links.setPendingCursor(taskId, reply.id);
      // Later messages belong to the feature that is about to start (or to nothing, once canceled).
      if (outcome.outcome === "repository_selected" || outcome.outcome === "pending_canceled") return;
    }
    // Past everything read, owner words or not, so a page of other messages never holds the cursor back.
    if (later.length > 0) yield* links.setPendingCursor(taskId, later.at(-1)!.id);
  });

  const pendingReplies = Effect.gen(function* () {
    for (const row of yield* links.pendingTasks(50)) {
      yield* quietly(`pending ${row.taskId}`, pendingThread(row.taskId, row.cursor).pipe(
        Effect.timeoutOrElse({ duration: FEATURE_TIMEOUT, orElse: () => Effect.fail(new Error("pending thread timed out")) }),
      ));
    }
  });

  const intake = Effect.gen(function* () {
    if (!ready()) return;
    yield* recoverOrphans;
    let after: string | undefined;
    for (let page = 0; page < 40; page++) {
      const listed = yield* boardCall("tasks.list", () => bridge.tasks.list({ channel: config.intakeChannel, state: "ready", limit: 50, ...(after === undefined ? {} : { after }) }));
      yield* Effect.forEach(listed.tasks, ({ message }) => quietly(`intake ${message.id}`, considerTask(message)), { discard: true });
      if (listed.tasks.length < 50 || listed.cursor === after) return;
      after = listed.cursor;
    }
  });

  // ---- effects ---------------------------------------------------------------------------------------------

  /** Deterministic per dispatch, so an idempotent replay to Sortie carries an identical payload. */
  const mcpFor = (dispatchId: string, createdAt: Date) => ({
    board: { bearer: Redacted.make(mintBearer(config.listenerSecret, dispatchId, createdAt.getTime())), url: `${config.publicUrl}/mcp` },
  });

  /** The branch a step's checkout uses: the candidate's recorded branch, or the feature's work branch. */
  const branchFor = Effect.fn("branchFor")(function* (dispatch: Dispatch) {
    const recorded = dispatch.candidate === null ? null : (yield* links.candidate(dispatch.featureId, dispatch.candidate.headSha))?.branch ?? null;
    return recorded ?? dispatch.workTarget?.writeBranch ?? null;
  });

  const followUpText = Effect.fn("followUpText")(function* (dispatch: Dispatch) {
    return followUpPrompt(dispatch, yield* branchFor(dispatch));
  });

  const finishWith = (dispatch: Dispatch, result: TaskResult) => submit(dispatch.featureId, { type: "AgentFinished", dispatchId: dispatch.id, result, at: deps.now() });

  /** The feature's latest earlier session of the same write step (or, for dispatches from before steps, the coder's). */
  const previousWriter = (state: FeatureState, dispatch: Pick<Dispatch, "repository" | "generation" | "id"> & { readonly stepId?: string }) => Object.values(state.tasks)
    .filter((task) => task.dispatch.id !== dispatch.id && task.sessionId !== null && task.dispatch.repository.toLowerCase() === dispatch.repository.toLowerCase()
      && (dispatch.stepId !== undefined && task.dispatch.stepId !== undefined ? task.dispatch.stepId === dispatch.stepId : kindOf(task.dispatch) === "write"))
    .sort((left, right) => right.dispatch.generation - left.dispatch.generation || (right.dispatch.attempt ?? 0) - (left.dispatch.attempt ?? 0))[0];

  /**
   * Continue `sessionId` with this dispatch's follow-up, only when it is idle: the first turn end after the recorded
   * sequence is then this dispatch's own. Null when the session no longer exists.
   */
  const resume = Effect.fn("resume")(function* (dispatch: Dispatch, sessionId: string, createdAt: Date) {
    const view = yield* sortie.get(sessionId).pipe(
      Effect.map((value): SessionView | null => value),
      Effect.catchTag("SortieFailure", (failure) => failure.kind === "missing" ? Effect.succeed(null) : Effect.fail(failure)),
    );
    if (view === null) return null;
    if (BUSY.has(view.status)) return "busy" as const;
    yield* store.attachSession(dispatch.id, sessionId, { resume: true, afterSeq: view.lastEventSeq });
    yield* sortie.message(sessionId, { text: yield* followUpText(dispatch), messageId: dispatch.id, mcp: mcpFor(dispatch.id, createdAt) });
    yield* submit(dispatch.featureId, { type: "SessionAttached", dispatchId: dispatch.id, sessionId });
    return sessionId;
  });

  /**
   * Takeover fence for a writer: every earlier session that wrote this feature's target must be confirmed ended
   * (terminal or gone) before a new session may write it. A live one is told to stop and the dispatch waits; a quiet
   * live writer is never replaced for being quiet (the coordinator only replaces confirmed failures).
   */
  const writersStopped = Effect.fn("writersStopped")(function* (state: FeatureState, dispatch: Dispatch) {
    const earlier = Object.values(state.tasks).filter((task) => task.dispatch.id !== dispatch.id && task.sessionId !== null && kindOf(task.dispatch) === "write"
      && task.dispatch.repository.toLowerCase() === dispatch.repository.toLowerCase());
    for (const sessionId of new Set(earlier.map((task) => task.sessionId!))) {
      const view = yield* sortie.get(sessionId).pipe(
        Effect.map((value): SessionView | null => value),
        Effect.catchTag("SortieFailure", (failure) => failure.kind === "missing" ? Effect.succeed(null) : Effect.fail(failure)),
      );
      if (view === null || TERMINAL.has(view.status)) continue;
      // A parked (idle) writer session of this same step is resumed rather than replaced; anything else is stopped first.
      if (view.status === "waiting" && dispatch.resumeSessionId === sessionId) continue;
      yield* sortie.stop(sessionId).pipe(Effect.catchTag("SortieFailure", (failure) => failure.kind === "missing" ? Effect.void : Effect.fail(failure)));
      return false;
    }
    return true;
  });

  /** An existing pull request target must still be open, in this repository, from this branch: never silently a new one. */
  const targetUsable = Effect.fn("targetUsable")(function* (dispatch: Dispatch) {
    const target = dispatch.workTarget;
    if (target === null || target === undefined || target.pullRequestUrl === null || github === null) return null;
    const seen = yield* attempt(github.pullRequest({ repository: dispatch.repository, pullRequestUrl: target.pullRequestUrl }));
    if (!seen.ok) return seen.failure.kind === "retryable" ? "retry" as const : runtimeFailure(seen.failure.kind === "missing" ? "pull_request_missing" : seen.failure.kind === "unconfigured" ? "github_unconfigured" : "github_auth", `GitHub could not confirm the target pull request (${seen.failure.code}).`);
    const observed = seen.value;
    if (observed.state !== "open") return runtimeFailure(observed.merged ? "pull_request_merged" : "pull_request_closed", `The target pull request #${observed.number} is ${observed.merged ? "merged" : "closed"}; Board will not open another one.`);
    if (!sameSha(observed.headRepository, observed.repository)) return runtimeFailure("pull_request_fork", `The target pull request #${observed.number} comes from a fork; Board only writes branches in ${observed.repository}.`);
    if (target.writeBranch !== null && observed.headRef !== "" && observed.headRef !== target.writeBranch) return runtimeFailure("unsupported_target", `The target pull request #${observed.number} is on ${observed.headRef}, not the work branch ${target.writeBranch}.`);
    return null;
  });

  const runDispatch = Effect.fn("runDispatch")(function* (effect: ClaimedEffect, dispatch: Dispatch) {
    const state = yield* store.loadFeature(dispatch.featureId);
    const stored = yield* store.getDispatch(dispatch.id);
    if (state === null || stored === null) return "done" as const;
    const task = state.tasks[dispatch.id];
    if (stored.sessionId !== null) {
      // A resumed session's follow-up is idempotent by messageId, so a crash before it was sent is recovered here.
      if (stored.resumesSession) yield* sortie.message(stored.sessionId, { text: yield* followUpText(dispatch), messageId: dispatch.id, mcp: mcpFor(dispatch.id, stored.createdAt) });
      yield* submit(dispatch.featureId, { type: "SessionAttached", dispatchId: dispatch.id, sessionId: stored.sessionId });
      return "done" as const;
    }
    const live = !isFinished(state) && state.generation === dispatch.generation && state.active.includes(dispatch.id) && task?.status === "pending";
    const age = deps.now() - stored.createdAt.getTime();
    if (!live) {
      // A previous attempt may have created a session whose answer was lost: learn it (same key) so it is stopped.
      if (effect.attempts > 1 && age < IDEMPOTENCY_WINDOW_MS && sortieAgent(dispatch, config) !== null) {
        const replay = yield* sortie.create(dispatch.id, yield* createPayload(dispatch, stored.createdAt)).pipe(Effect.option);
        if (replay._tag === "Some") {
          yield* store.attachSession(dispatch.id, replay.value.sessionId);
          yield* submit(dispatch.featureId, { type: "SessionAttached", dispatchId: dispatch.id, sessionId: replay.value.sessionId });
        }
      }
      return "done" as const;
    }
    const agent = sortieAgent(dispatch, config);
    if (agent === null) {
      yield* finishWith(dispatch, runtimeFailure("unknown_agent", `No deployed definition runs ${dispatch.agent} for ${dispatch.stepId ?? dispatch.stage}.`));
      return "done" as const;
    }
    // Deferrals below never reach Sortie, so they hand their attempt back: `attempts` counts only real tries, and a
    // dispatch held for days by drain is not mistaken for one that may have started (idempotency_unconfirmed).
    if (!ready() || !deployed.agents!.has(agent)) return { retryIn: 300, uncounted: true } as const;
    // The kill switch: no new or resumed session while draining. The effect stays queued; nothing is lost or dropped.
    if (draining()) return { retryIn: 300, uncounted: true } as const;
    if (effect.attempts > 1 && age >= IDEMPOTENCY_WINDOW_MS) {
      yield* finishWith(dispatch, runtimeFailure("idempotency_unconfirmed", "Board could not confirm whether this dispatch started within Sortie's idempotency window; check Sortie for a session of this dispatch."));
      return "done" as const;
    }
    if (config.maxActiveSessions > 0 && (yield* links.liveSessions) >= config.maxActiveSessions) return { retryIn: 60, uncounted: true } as const;
    if (config.maxDispatchesPerDay > 0 && (yield* links.dispatchesSince(24)) >= config.maxDispatchesPerDay) return { retryIn: 900, uncounted: true } as const;
    const kind = kindOf(dispatch);
    const v2 = dispatch.stepId !== undefined;

    // Continue the step's own session when the coordinator asked for it (the agent keeps its context and branch).
    const legacyResume = !v2 && kind === "write" && (dispatch.candidate !== null || previousWriter(state, dispatch) !== undefined) ? previousWriter(state, dispatch)?.sessionId ?? null : null;
    const resumeId = dispatch.resumeSessionId ?? legacyResume;
    if (resumeId !== null && resumeId !== undefined) {
      const resumed = yield* resume(dispatch, resumeId, stored.createdAt);
      if (resumed === "busy") return { retryIn: 60 } as const;
      if (resumed !== null) return "done" as const;
      // The session is gone: a writer continues on a fresh session on the same target, below.
    }

    const payload = yield* createPayload(dispatch, stored.createdAt);
    if (kind === "write" && !deployed.capabilities.has("branch_lease")) {
      // Without the control plane's branch lock another requester could write the same branch: fail closed, explicitly.
      yield* finishWith(dispatch, runtimeFailure("unsupported_target", "Sortie does not enforce a write lease per branch (the server lacks the branch_lease capability); Board will not start a writer without it."));
      return "done" as const;
    }
    if (kind === "write") {
      const target = dispatch.workTarget ?? null;
      const continuing = target !== null && (target.headSha !== null || target.mode === "existing") || dispatch.candidate !== null;
      if (payload.workBranch === undefined && continuing) {
        // Without a work target the runtime would write a new branch beside the existing one: refuse, never duplicate.
        yield* finishWith(dispatch, runtimeFailure("unsupported_target", "Sortie cannot start a new session on the feature's existing branch (the server lacks the work_target capability, or the branch is unknown). Board will not create a second branch or pull request."));
        return "done" as const;
      }
      if (!(yield* writersStopped(state, dispatch))) return { retryIn: 30 } as const;
      const usable = yield* targetUsable(dispatch);
      if (usable === "retry") return { retryIn: 120 } as const;
      if (usable !== null) { yield* finishWith(dispatch, usable); return "done" as const; }
    }
    if (inspects(dispatch) && !deployed.capabilities.has("inspect_target")) {
      // Without a runtime-attested checkout a verdict cannot be tied to the candidate: fail closed, never trust the agent.
      yield* finishWith(dispatch, runtimeFailure("unsupported_target", "Sortie cannot pin and attest a reviewer's checkout (the server lacks the inspect_target capability); Board will not accept an unattested review."));
      return "done" as const;
    }
    if (inspects(dispatch) && (dispatch.candidate === null || payload.baseBranch === undefined)) {
      yield* finishWith(dispatch, runtimeFailure("unsupported_target", "Board has no recorded branch for the candidate commit, so a reviewer cannot check it out."));
      return "done" as const;
    }
    const created = yield* sortie.create(dispatch.id, payload);
    yield* store.attachSession(dispatch.id, created.sessionId);
    if (payload.workBranch !== undefined) {
      // The runtime must write exactly the requested branch; anything else is stopped before it can push.
      const view = yield* sortie.get(created.sessionId).pipe(Effect.option);
      if (view._tag === "Some" && view.value.branch !== null && view.value.branch !== payload.workBranch) {
        yield* sortie.stop(created.sessionId).pipe(Effect.ignore);
        yield* submit(dispatch.featureId, { type: "SessionAttached", dispatchId: dispatch.id, sessionId: created.sessionId });
        yield* finishWith(dispatch, runtimeFailure("unsupported_target", `Sortie started the writer on ${view.value.branch}, not the work branch ${payload.workBranch}; it was stopped.`));
        return "done" as const;
      }
    }
    yield* submit(dispatch.featureId, { type: "SessionAttached", dispatchId: dispatch.id, sessionId: created.sessionId });
    return "done" as const;
  });

  const createPayload = Effect.fn("createPayload")(function* (dispatch: Dispatch, createdAt: Date) {
    const agent = sortieAgent(dispatch, config) ?? dispatch.agent;
    const kind = kindOf(dispatch);
    const candidateBranch = inspects(dispatch) ? yield* branchFor(dispatch) : null;
    const firstLine = dispatch.request.split("\n").find((line) => line.trim() !== "")?.trim() ?? dispatch.featureId;
    const target = kind === "write" ? dispatch.workTarget ?? null : null;
    const legacyBranch = kind === "write" && target !== null && target.writeBranch === null && dispatch.candidate !== null
      ? (yield* links.candidate(dispatch.featureId, dispatch.candidate.headSha))?.branch ?? null : null;
    const writeBranch = target?.writeBranch ?? legacyBranch;
    const useTarget = kind === "write" && writeBranch !== null && deployed.capabilities.has("work_target");
    return {
      agent,
      prompt: dispatchPrompt(dispatch, { candidateBranch }),
      ...(kind === "write" ? { title: clip(firstLine, 200) } : {}),
      repository: dispatch.repository,
      ...(candidateBranch === null ? (target?.baseBranch ? { baseBranch: target.baseBranch } : {}) : { baseBranch: candidateBranch }),
      ...(useTarget ? { workBranch: writeBranch, ...(target!.headSha === null ? {} : { expectedHead: target!.headSha.toLowerCase() }) } : {}),
      // A reviewer checks out exactly the pinned candidate, or the runtime refuses to start it.
      ...(candidateBranch !== null && dispatch.candidate !== null && deployed.capabilities.has("inspect_target") ? { inspectHead: dispatch.candidate.headSha.toLowerCase() } : {}),
      metadata: {
        feature: dispatch.featureId, dispatch: clip(dispatch.id, 1024), stage: dispatch.stage, generation: String(dispatch.generation),
        ...(dispatch.stepId === undefined ? {} : { step: dispatch.stepId, attempt: String(dispatch.attempt ?? 1) }),
      },
      callback: { url: `${config.publicUrl}/sortie`, events: ["turn_completed" as const] },
      mcp: mcpFor(dispatch.id, createdAt),
      ...(config.handoffFenceDepth === null ? {} : { depth: config.handoffFenceDepth }),
    };
  });

  const runStop = Effect.fn("runStop")(function* (dispatchId: string, sessionId: string | null) {
    const id = sessionId ?? (yield* store.getDispatch(dispatchId))?.sessionId ?? null;
    if (id === null) return "done" as const;
    yield* sortie.stop(id).pipe(Effect.catchTag("SortieFailure", (failure) => failure.kind === "missing" ? Effect.void : Effect.fail(failure)));
    return "done" as const;
  });

  /** A durable timer fired: the coordinator decides whether the step is still due. */
  const runWake = Effect.fn("runWake")(function* (featureId: string, payload: Extract<ClaimedEffect["payload"], { type: "Wake" }>) {
    const now = deps.now();
    if (now < payload.at) return { retryIn: Math.max(1, Math.ceil((payload.at - now) / 1000)) } as const;
    yield* submit(featureId, { type: "RetryDue", stepId: payload.stepId, attempt: payload.attempt, at: now }).pipe(
      Effect.catchTag("FeatureMissing", () => Effect.void),
    );
    return "done" as const;
  });

  const toAssignment = (observation: Observation): AssignmentObservation => ({
    sessionStatus: observation.sessionStatus, progressedAt: observation.progressedAt.getTime(), observedAt: observation.observedAt.getTime(),
    heartbeatAt: observation.heartbeatAt?.getTime() ?? null,
    activeCommand: observation.activity === null ? null : { label: observation.activity.label, startedAt: observation.activity.startedAt.getTime() },
    models: observation.models,
  });

  /** The feature's status as the shared projection, for any surface. */
  const statusText = Effect.fn("statusText")(function* (state: FeatureState) {
    const ids = planSteps(state).map((step) => step.dispatchId).filter((id): id is string => id !== null);
    const observed = yield* links.observations(ids);
    const projection = statusOf(state, new Map([...observed].map(([id, item]) => [id, toAssignment(item)])), deps.now());
    const rendered = renderStatus(projection, deps.now());
    return { projection, text: redactSecrets(draining() ? `${rendered}\n${DRAIN_STATUS}` : rendered) };
  });

  /**
   * Refresh the pinned status on Board and Slack: one message per surface, edited in place. Coalesced (a newer queued
   * refresh supersedes this one; identical text is not re-sent; edits are spaced unless the headline changes) and
   * isolated: one surface failing never holds the other, and never execution.
   */
  const runStatus = Effect.fn("runStatus")(function* (effect: ClaimedEffect) {
    if (yield* store.newerStatusQueued(effect.featureId, effect.sequence)) return "done" as const;
    const state = yield* store.loadFeature(effect.featureId);
    const link = yield* links.byFeature(effect.featureId);
    if (state === null || link === null) return "done" as const;
    const { projection, text } = yield* statusText(state);
    const hash = createHash("sha256").update(text).digest("hex");
    const last = statusSentAt.get(state.id);
    if (last !== undefined && last.headline === projection.headline && deps.now() - last.at < STATUS_MIN_INTERVAL_MS && !isFinished(state)) {
      return { retryIn: Math.ceil((STATUS_MIN_INTERVAL_MS - (deps.now() - last.at)) / 1000) } as const;
    }
    const waits: number[] = [];
    const surface = Effect.fn("statusSurface")(function* (channel: DeliveryChannel, post: Effect.Effect<string, DeliveryFailure>, edit: (ref: string) => Effect.Effect<void, DeliveryFailure>) {
      const current = yield* links.statusMessage(state.id, channel);
      if (current?.hash === hash) return;
      if ((current?.attempts ?? 0) >= MAX_DELIVERY_ATTEMPTS) return; // A recorded failure; a later change tries again.
      const sent = yield* (current?.ref ? edit(current.ref).pipe(Effect.as(current.ref)) : post).pipe(
        Effect.map((ref) => ({ ok: true as const, ref })),
        Effect.catch((failure: DeliveryFailure) => Effect.succeed({ ok: false as const, failure })),
      );
      if (sent.ok) { yield* links.recordStatusMessage(state.id, channel, sent.ref, hash); return; }
      yield* links.recordStatusMessage(state.id, channel, null, null, sent.failure.code);
      yield* Effect.logWarning(`${channel} status of ${state.id} failed: ${sent.failure.code}`);
      if (!sent.failure.permanent) waits.push(Math.min(3600, Math.max(sent.failure.retryAfter ?? 0, 30)));
    });
    yield* surface("board",
      boardCall("reply", () => bridge.reply(link.taskId, { id: `status:${state.id}`, text: clip(text, 9000) })).pipe(Effect.map((written) => written.id), Effect.mapError(classifyBoard)),
      (ref) => boardCall("edit", () => bridge.edit(ref, clip(text, 9000))).pipe(Effect.asVoid, Effect.mapError(classifyBoard)));
    if (link.slack !== null && deps.slackStatus) {
      const thread = link.slack, slack = deps.slackStatus;
      yield* surface("slack",
        slack.post(thread, clip(text, 3500)).pipe(Effect.mapError(classifySlack)),
        (ts) => slack.update(thread, ts, clip(text, 3500)).pipe(Effect.mapError(classifySlack)));
    }
    statusSentAt.set(state.id, { at: deps.now(), headline: projection.headline });
    return waits.length === 0 ? "done" as const : { retryIn: Math.max(...waits) } as const;
  });


  type Outcome = "done" | { readonly retryIn: number; readonly uncounted?: boolean };
  type Delivered = "delivered" | "failed" | { readonly retryIn: number; readonly code: string };

  /**
   * One channel of one note, at most `MAX_DELIVERY_ATTEMPTS` times. `attempting` is written before the call: Slack has
   * no idempotency key, so a crash after Slack accepted a post re-posts it at most once more (bounded duplicate).
   */
  const deliver = Effect.fn("deliver")(function* (effectId: string, channel: DeliveryChannel, send: Effect.Effect<void, DeliveryFailure>) {
    const existing = yield* links.delivery(effectId, channel);
    if (existing?.status === "delivered" || existing?.status === "failed") return existing.status;
    const attempts = yield* links.beginDelivery(effectId, channel);
    if (attempts === 0) return ((yield* links.delivery(effectId, channel))?.status === "failed" ? "failed" : "delivered") satisfies Delivered;
    const failure = yield* send.pipe(Effect.as(null), Effect.catch((error: DeliveryFailure) => Effect.succeed(error)));
    if (failure === null) {
      yield* links.endDelivery(effectId, channel, "delivered");
      return "delivered" satisfies Delivered;
    }
    if (failure.permanent || attempts >= MAX_DELIVERY_ATTEMPTS) {
      yield* links.endDelivery(effectId, channel, "failed", failure.code);
      yield* Effect.logWarning(`${channel} delivery of ${effectId} failed: ${failure.code}`);
      return "failed" satisfies Delivered;
    }
    yield* links.endDelivery(effectId, channel, "pending", failure.code);
    return { retryIn: Math.min(3600, Math.max(failure.retryAfter ?? 0, 5 * 2 ** Math.min(attempts, 9))), code: failure.code } satisfies Delivered;
  });

  const boardSend = (taskId: string, id: string, text: string) =>
    boardCall("reply", () => bridge.reply(taskId, { id, text: clip(redactSecrets(text), 9000) })).pipe(Effect.asVoid, Effect.mapError(classifyBoard));
  const slackSend = (thread: SlackThread, text: string) =>
    deps.slack === null ? Effect.fail({ permanent: true, code: "slack_not_configured" } satisfies DeliveryFailure)
      : deps.slack(thread, clip(redactSecrets(text), 3500)).pipe(Effect.mapError(classifySlack));

  /** Notes never block execution (separate lane) and each channel settles independently; failures are reported. */
  const runNote = Effect.fn("runNote")(function* (featureId: string, id: string, text: string) {
    const link = yield* links.byFeature(featureId);
    if (link === null) return "done" as const;
    const board = yield* deliver(id, "board", boardSend(link.taskId, id, text));
    const slack: Delivered = link.slack === null || deps.slack === null ? "delivered" : yield* deliver(id, "slack", slackSend(link.slack, text));
    if (slack === "failed" && board === "delivered") {
      const code = (yield* links.delivery(id, "slack"))?.lastError ?? "unknown";
      yield* deliver(`${id}:slack-failed`, "board", boardSend(link.taskId, `${id}:slack-failed`, `Board could not deliver the update above to Slack (${code}). Execution is not affected.`));
    }
    if (board === "failed" && slack === "delivered" && link.slack !== null && deps.slack !== null) {
      const code = (yield* links.delivery(id, "board"))?.lastError ?? "unknown";
      yield* deliver(`${id}:board-failed`, "slack", slackSend(link.slack, `Board could not record this update in its own thread (${code}). Execution is not affected.`));
    }
    const waits = [board, slack].filter((item): item is { retryIn: number; code: string } => typeof item === "object");
    return waits.length === 0 ? "done" as const : { retryIn: Math.max(...waits.map((item) => item.retryIn)) } as const;
  });

  const execute = (effect: ClaimedEffect): Effect.Effect<Outcome, unknown> => {
    const payload = effect.payload;
    switch (payload.type) {
      case "Dispatch": return runDispatch(effect, payload.dispatch);
      case "Stop": return runStop(payload.dispatchId, payload.sessionId);
      case "Note": return runNote(effect.featureId, payload.id, payload.text);
      case "Wake": return runWake(effect.featureId, payload);
      case "Status": return runStatus(effect);
    }
  };

  const executeBounded = (effect: ClaimedEffect): Effect.Effect<Outcome, unknown> => execute(effect).pipe(
    Effect.timeoutOrElse({ duration: EFFECT_TIMEOUT, orElse: () => Effect.fail(new Error("effect timed out")) }),
  );

  const backoff = (attempts: number): Outcome => ({ retryIn: Math.min(3600, 5 * 2 ** Math.min(attempts, 10)) });

  const runEffects = (workerId: string) => Effect.gen(function* () {
    const claimed = yield* store.claimEffects(workerId, { limit: 20, leaseSeconds: 120 });
    for (const effect of claimed) {
      const payload = effect.payload;
      const outcome: Outcome = yield* executeBounded(effect).pipe(
        Effect.catch((error: unknown): Effect.Effect<Outcome, unknown> =>
          error instanceof SortieFailure && error.kind === "permanent" && payload.type === "Dispatch"
            ? finishWith(payload.dispatch, runtimeFailure(error.code === "repository_not_allowed" ? "repository_not_allowed" : "sortie_refused", `Sortie refused the ${payload.dispatch.agent} dispatch (${error.code}).`)).pipe(Effect.as("done" as Outcome))
            : Effect.fail(error)),
        Effect.catchCause((cause): Effect.Effect<Outcome> => Effect.logWarning(`effect ${effect.id} failed`, cause).pipe(Effect.as(backoff(effect.attempts)))),
      );
      if (outcome === "done") yield* quietly(`ack ${effect.id}`, store.ackEffect(effect.id, effect.claimToken));
      else yield* quietly(`retry ${effect.id}`, store.retryEffect(effect.id, effect.claimToken, outcome.retryIn, outcome.uncounted === true));
    }
    return claimed.length;
  });

  // ---- session results -------------------------------------------------------------------------------------

  const TURN_END = new Set(["turn_completed", "session.completed", "session.failed", "session.stopped"]);

  /**
   * The handoff that ends this dispatch's turn, from events after the dispatch began, or null while it runs. Also the
   * provider's announced reset time when the turn hit a usage limit (the retry waits at least that long).
   */
  const finishedHandoff = Effect.fn("finishedHandoff")(function* (sessionId: string, afterSeq: number, view: SessionView) {
    let resetsAt: number | null = null;
    if (afterSeq === 0) {
      const done = isTerminalStatus(view.status) || (view.status === "waiting" && view.handoff !== null);
      return done ? { found: true as const, handoff: view.handoff, resetsAt } : { found: false as const, resetsAt };
    }
    let after = afterSeq;
    let found: { found: true; handoff: SessionView["handoff"]; resetsAt: number | null } | { found: false; resetsAt: number | null } = { found: false, resetsAt };
    for (let page = 0; page < 20; page++) {
      const events = yield* sortie.events(sessionId, after);
      if (page === 0 && events.firstSeq > afterSeq + 1 && isTerminalStatus(view.status) && view.lastEventSeq > afterSeq) {
        return { found: true as const, handoff: view.handoff, resetsAt }; // Pruned: the current state is the best evidence.
      }
      for (const event of events.events) {
        const data = event.data as Record<string, unknown>;
        if (event.type === "rate_limited" && typeof data["resetsAt"] === "number") resetsAt = data["resetsAt"];
        if (TURN_END.has(event.type) && "handoff" in data) found = { found: true, handoff: data["handoff"] as SessionView["handoff"], resetsAt };
      }
      if (events.events.length < 500) break;
      after = events.events.at(-1)!.seq;
    }
    return { ...found, resetsAt };
  });

  // ---- GitHub ------------------------------------------------------------------------------------------------

  const sameSha = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

  const describeFailure = (failure: Pick<GitHubFailure, "kind" | "code">): Verification => {
    switch (failure.kind) {
      case "retryable": return { tag: "waiting", reason: `GitHub is unavailable (${failure.code}).` };
      case "unconfigured": return { tag: "blocked", code: "github_unconfigured", summary: "Board has no usable GitHub credentials, so it cannot confirm the pull request head. Nothing was approved." };
      case "auth": return { tag: "blocked", code: "github_auth", summary: `GitHub refused Board's credentials (${failure.code}). The app needs read access to pull requests on this repository.` };
      case "missing": return { tag: "blocked", code: "pull_request_missing", summary: "GitHub does not show this pull request to Board's app. Confirm the pull request and that the app is installed on the repository." };
      case "mismatch": return { tag: "blocked", code: "unsupported_target", summary: `The pull request is not in the feature's repository (${failure.code}).` };
    }
  };

  /** Adopt a head GitHub reports that the coordinator has not seen: record its branch, then submit it as the new candidate. */
  const adoptHead = Effect.fn("adoptHead")(function* (state: FeatureState, candidate: Candidate, observed: PullRequestObservation) {
    const previous = yield* links.candidate(state.id, candidate.headSha);
    if (observed.headRef !== "") yield* links.recordCandidate(state.id, observed.headSha, observed.headRef, previous?.sessionId ?? "github");
    yield* submit(state.id, { type: "CandidateChanged", candidate: { headSha: observed.headSha, pullRequestUrl: candidate.pullRequestUrl } });
  });

  const attempt = <A>(effect: Effect.Effect<A, GitHubFailure>) =>
    effect.pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catchTag("GitHubFailure", (failure) => Effect.succeed({ ok: false as const, failure })),
    );

  /**
   * Compare the coordinator's candidate with GitHub: the pull request is in this repository, open, same-repository,
   * and its head is exactly the candidate's. A moved head is adopted. CI is not Board's business: it is never read.
   */
  const verifyCandidate = Effect.fn("verifyCandidate")(function* (state: FeatureState, candidate: Candidate) {
    if (github === null) return describeFailure({ kind: "unconfigured", code: "github_not_configured" });
    const ref = { repository: state.repository, pullRequestUrl: candidate.pullRequestUrl };
    const first = yield* attempt(github.pullRequest(ref));
    if (!first.ok) return describeFailure(first.failure);
    const observed = first.value;
    if (observed.state !== "open") {
      return { tag: "blocked", code: observed.merged ? "pull_request_merged" : "pull_request_closed", summary: observed.merged ? `Pull request #${observed.number} was already merged. Board never merges; decide how to continue, then reply here.` : `Pull request #${observed.number} is closed. Reopen it or point Board at another pull request, then reply here.` } as const satisfies Verification;
    }
    if (!sameSha(observed.headRepository, observed.repository)) {
      return { tag: "blocked", code: "pull_request_fork", summary: `Pull request #${observed.number} comes from a fork (${observed.headRepository}); Board only reviews branches in ${observed.repository}.` } as const satisfies Verification;
    }
    if (!sameSha(observed.headSha, candidate.headSha)) {
      yield* adoptHead(state, candidate, observed);
      return { tag: "moved", headSha: observed.headSha } as const satisfies Verification;
    }
    return { tag: "verified" } as const satisfies Verification;
  });

  /**
   * An approval counts only if GitHub confirms the candidate: the attested SHA is checked by the coordinator, and this
   * checks that SHA is still the live head of the open pull request. Null: try again later.
   */
  const gateApproval = Effect.fn("gateApproval")(function* (state: FeatureState, dispatch: Dispatch, result: TaskResult) {
    const candidate = dispatch.candidate;
    const claim = result.claim;
    const approving = claim?.kind === "verdict" ? claim.verdict === "approve" : result.status === "approve";
    if (!inspects(dispatch) || !approving || candidate === null) return result;
    if (isFinished(state) || state.generation !== dispatch.generation) return result; // Stale: the coordinator ignores it.
    const verification = yield* verifyCandidate(state, candidate);
    switch (verification.tag) {
      case "waiting":
        yield* Effect.logInfo(`dispatch ${dispatch.id} waits on GitHub: ${verification.reason}`);
        return null;
      case "verified": return result;
      case "moved": return null;
      case "blocked": return runtimeFailure(verification.code, verification.summary);
    }
  });

  /** Notice a head that moved after review (or while reviewing), including on features already reviewed. */
  const watchFeature = Effect.fn("watchFeature")(function* (state: FeatureState) {
    const candidate = state.candidate;
    if (github === null || candidate === null || finishedPulls.has(state.id)) return false;
    // A writer is still pushing: its own handoff reports the head. Interrupting it would cut the work off.
    if (planSteps(state).some((step) => step.spec.kind === "write" && (step.status === "running" || step.status === "retry_wait"))) return false;
    const at = deps.now();
    if (state.status === "reviewed_pr" && at - (watchedAt.get(state.id) ?? 0) < REVIEWED_WATCH_INTERVAL_MS) return false;
    watchedAt.set(state.id, at);
    const seen = yield* attempt(github.pullRequest({ repository: state.repository, pullRequestUrl: candidate.pullRequestUrl }));
    if (!seen.ok) {
      yield* Effect.logWarning(`github observation of ${state.id} failed: ${seen.failure.kind} ${seen.failure.code}`);
      return true;
    }
    const observed = seen.value;
    if (observed.state !== "open") {
      if (state.status === "reviewed_pr") finishedPulls.add(state.id);
      yield* Effect.logWarning(`pull request of ${state.id} is ${observed.merged ? "merged" : "closed"}`);
      return true;
    }
    if (sameSha(observed.headSha, candidate.headSha)) return true;
    if (!sameSha(observed.headRepository, observed.repository)) {
      yield* Effect.logWarning(`pull request of ${state.id} moved to a fork head; ignored`);
      return true;
    }
    yield* adoptHead(state, candidate, observed);
    return true;
  });

  const watch = Effect.gen(function* () {
    if (github === null) return;
    let budget = WATCH_BUDGET;
    for (const list of [store.listUnfinishedFeatures, store.listReviewedFeatures]) {
      let after: string | undefined;
      for (let page = 0; page < 1000 && budget > 0; page++) {
        const listed = yield* list(after, 100);
        for (const state of listed.features) {
          if (budget <= 0) break;
          const used = yield* watchFeature(state).pipe(Effect.catchCause((cause) => Effect.logWarning(`watch ${state.id}`, cause).pipe(Effect.as(true))));
          if (used) budget--;
        }
        if (listed.nextCursor === null) break;
        after = listed.nextCursor;
      }
    }
  });

  /**
   * A PR that appeared after the turn ended (the runner retried it): accepted only when GitHub shows it open, in the
   * feature's repository, from the same repository, on the pushed branch or at the pushed commit.
   */
  const confirmPullRequest = Effect.fn("confirmPullRequest")(function* (repository: string, url: string, headSha: string, branch: string | null) {
    if (github === null) return false;
    const seen = yield* attempt(github.pullRequest({ repository, pullRequestUrl: url }));
    if (!seen.ok) return false;
    const observed = seen.value;
    return observed.state === "open" && sameSha(observed.repository, repository) && sameSha(observed.headRepository, observed.repository)
      && (sameSha(observed.headSha, headSha) || (branch !== null && branch !== "" && observed.headRef === branch));
  });

  /**
   * GitHub's view of a write step's recorded pull request, for a turn that pushed nothing. Null: GitHub is temporarily
   * unavailable (ask again later). Never derived from the agent's words.
   */
  const checkPublication = Effect.fn("checkPublication")(function* (repository: string, identity: { readonly sha: string; readonly pullRequestUrl: string }) {
    const base = { sha: identity.sha.toLowerCase(), pullRequestUrl: identity.pullRequestUrl };
    if (github === null) return { ...base, state: "unverified", headSha: null, headRef: null, sameRepository: false, detail: "github_not_configured" } satisfies PublicationCheck;
    const seen = yield* attempt(github.pullRequest({ repository, pullRequestUrl: identity.pullRequestUrl }));
    if (!seen.ok) {
      if (seen.failure.kind === "retryable") return null;
      return { ...base, state: seen.failure.kind === "missing" ? "missing" : "unverified", headSha: null, headRef: null, sameRepository: false, detail: seen.failure.code } satisfies PublicationCheck;
    }
    const pr = seen.value;
    return {
      ...base, state: pr.state === "open" ? "open" : pr.merged ? "merged" : "closed",
      headSha: SHA.test(pr.headSha) ? pr.headSha.toLowerCase() : null, headRef: pr.headRef === "" ? null : pr.headRef,
      sameRepository: sameSha(pr.repository, repository) && sameSha(pr.headRepository, pr.repository),
    } satisfies PublicationCheck;
  });

  /**
   * A held write whose last turn claimed completion without a push ("no progress": no push observed), from before
   * Board verified publications: read that session's checkout from Sortie and the step's pull request from GitHub, and
   * submit both as runtime facts. The coordinator decides; a still-unpublished step stays held.
   */
  const reconcilePublication = Effect.fn("reconcilePublication")(function* (state: FeatureState) {
    if (state.status !== "blocked" || github === null) return;
    for (const step of planSteps(state)) {
      if (step.spec.kind !== "write" || step.status !== "held" || step.hold?.kind !== "no_progress") continue;
      const latest = latestAttempt(state, step.spec.id);
      const task = latest?.task;
      if (latest === null || task?.result?.claim?.kind !== "complete" || task.result.facts?.pushedSha !== null || task.sessionId === null) continue;
      const identity = publishedIdentity(state, step.spec.id);
      if (identity === null || identity.pullRequestUrl === null) continue;
      const key = `${state.id}:${latest.dispatchId}`;
      const at = deps.now();
      if (at - (publicationCheckedAt.get(key) ?? 0) < RECOVERY_INTERVAL_MS) continue;
      publicationCheckedAt.set(key, at);
      const view = yield* sortie.get(task.sessionId).pipe(Effect.option);
      const head = view._tag === "Some" ? view.value.handoff?.inspected?.head ?? null : null;
      if (head === null || !SHA.test(head)) continue;
      const check = yield* checkPublication(state.repository, { sha: identity.sha, pullRequestUrl: identity.pullRequestUrl });
      if (check === null) { publicationCheckedAt.delete(key); continue; }
      yield* submit(state.id, { type: "PublicationReconciled", stepId: step.spec.id, dispatchId: latest.dispatchId, checkedOutSha: head.toLowerCase(), publication: check, at });
    }
  });

  /**
   * Steps an earlier version held for an operator after a runtime error that is now retried on a fresh session (an
   * expired Claude credential, a used-up session budget): classify each once more. No external facts are needed; the
   * coordinator applies only the current rules to the stored result.
   */
  const reclassifyHolds = Effect.fn("reclassifyHolds")(function* (state: FeatureState) {
    if (isFinished(state)) return;
    for (const step of planSteps(state)) {
      if (step.status !== "held" || step.hold?.responsibility !== "operator" || !RECLASSIFIED_CODES.has(step.hold.kind) || (step.counters.credentials ?? 0) > 0) continue;
      const latest = latestAttempt(state, step.spec.id);
      if (latest === null || latest.task.result?.facts?.errorCode !== step.hold.kind) continue;
      yield* submit(state.id, { type: "HoldReclassified", stepId: step.spec.id, dispatchId: latest.dispatchId, at: deps.now() });
    }
  });

  const settleDispatch = Effect.fn("settleDispatch")(function* (dispatchId: string, sessionId: string) {
    const stored = yield* store.getDispatch(dispatchId);
    if (stored === null || stored.sessionId !== sessionId) return;
    const state = yield* store.loadFeature(stored.featureId);
    const task = state?.tasks[dispatchId];
    if (state == null || task?.status !== "running") return;
    const dispatch = stored.request;
    const kind = kindOf(dispatch);
    const seen = yield* sortie.get(sessionId).pipe(
      Effect.map((view): SessionView | null => view),
      Effect.catchTag("SortieFailure", (failure) => failure.kind === "missing" ? Effect.succeed(null) : Effect.fail(failure)),
    );
    if (seen === null) {
      // Confirmed loss: nothing more can arrive from this session. A fresh session continues the same target.
      yield* finishWith(dispatch, runtimeFailure("lost", `The ${dispatch.agent} session ${sessionId} no longer exists in Sortie (its VM was lost or expired).`, { lifecycle: "lost" }));
      return;
    }
    const view = seen;
    const heartbeat = view.heartbeatAt ?? null;
    yield* links.observe(dispatchId, view.status, view.lastEventSeq, new Date(deps.now()), {
      heartbeatAt: heartbeat === null ? null : new Date(heartbeat),
      activity: view.activity === null || view.activity === undefined ? null : { label: view.activity.label, startedAt: new Date(view.activity.startedAt) },
      // The running turn's live observation first; the last finished turn's otherwise. Never the configured model.
      models: view.turnModels ?? view.models ?? null,
    });
    // Runtime observations change independently of the scheduler version. Queue a durable refresh even when the
    // running turn has not completed; otherwise the pinned message remains stuck at its initial observation.
    const observationKey = createHash("sha256").update(JSON.stringify({
      sessionId, seq: view.lastEventSeq, heartbeat, status: view.status,
      activity: view.activity ?? null, models: view.turnModels ?? view.models ?? null,
    })).digest("hex");
    yield* store.updateFeature(state.version, { state, effects: [{ type: "Status", id: `${state.id}:runtime:${observationKey}` }] }).pipe(
      Effect.catchTag("StoreConflict", () => Effect.void), // A newer transition will publish, or the next pass retries.
    );
    // Boat's hourly VM start limit: the session starts on its own; the thread is told once, plainly.
    if (view.waiting?.reason === "boat_start_limit") {
      yield* submit(state.id, { type: "SessionWaiting", dispatchId, until: view.waiting.until, at: deps.now() }).pipe(Effect.ignore);
    }
    const finished = yield* finishedHandoff(sessionId, stored.afterSeq, view);
    if (!finished.found) {
      // Quiet is never failure: a long install or test run emits nothing for hours, so there is no silence limit.
      // Board observes and reports it (status shows the heartbeat and active command) and acts only on confirmed loss:
      // the session is gone (above), or a terminal event ended it (handled below, with or without a handoff).
      return;
    }
    const expected = sortieAgent(dispatch, config);
    const handoff = finished.handoff;
    const retryAfterMs = finished.resetsAt === null ? null : Math.max(0, finished.resetsAt - deps.now());
    let result: TaskResult;
    if (view.agent !== expected) {
      result = runtimeFailure("agent_mismatch", "The session's agent does not match this dispatch.", { mismatch: "agent" });
    } else if (handoff === null) {
      const code = view.error?.code ?? "no_result";
      result = runtimeFailure(code, clip(view.error?.message ?? `The session ${view.status} without a result.`, 2000), { lifecycle: "no_result", retryAfterMs });
    } else if (`${handoff.repo.owner}/${handoff.repo.name}`.toLowerCase() !== dispatch.repository.toLowerCase()) {
      result = runtimeFailure("repository_mismatch", "The session worked in a different repository than the feature's.", { mismatch: "repository" });
    } else {
      let pullRequest = handoff.pullRequest;
      if (kind === "write" && handoff.pushed && handoff.headSha !== null && pullRequest === null) {
        // The runtime opens the pull request after the push: wait (bounded) for it rather than settle without it.
        const late = view.pullRequest;
        if (late !== null && (yield* confirmPullRequest(dispatch.repository, late.url, handoff.headSha, handoff.branch || view.branch))) {
          pullRequest = late;
        } else if (late === null) {
          const since = pullWaitingSince.get(dispatchId) ?? deps.now();
          pullWaitingSince.set(dispatchId, since);
          if (deps.now() - since < PULL_WAIT_MS && handoff.error === null) return;
        }
      }
      pullWaitingSince.delete(dispatchId);
      const created = kind === "write" && pullRequest !== null && (state.workTarget.pullRequestUrl === null || state.workTarget.pullRequestUrl !== pullRequest.url);
      result = normalizeHandoff(dispatch, { ...handoff, pullRequest, models: handoff.models ?? view.models ?? null }, { createdThisTurn: created, retryAfterMs });
      // A read-only session's checkout comes only from the runner's own git reading (`handoff.inspected`), never from
      // the agent's words or the session's pushed head: normalizeHandoff carries it into the facts.
      if (kind === "write" && result.facts?.pushedSha && handoff.pushed && handoff.branch !== "") {
        yield* links.recordCandidate(dispatch.featureId, result.facts.pushedSha, handoff.branch, sessionId);
      }
    }
    if (result.facts?.errorCode === "work_target_moved" && github !== null && state.workTarget.pullRequestUrl !== null) {
      // A compare-and-swap refusal: learn the actual head so the retry continues from it instead of looping.
      const seen = yield* attempt(github.pullRequest({ repository: dispatch.repository, pullRequestUrl: state.workTarget.pullRequestUrl }));
      if (seen.ok && seen.value.state === "open" && sameSha(seen.value.headRepository, seen.value.repository) && SHA.test(seen.value.headSha)) {
        result = { ...result, facts: { ...result.facts, observedHead: seen.value.headSha.toLowerCase() } };
        // Reviewers of the head Board continues from check it out by branch, as for any adopted head.
        if (seen.value.headRef !== "") yield* links.recordCandidate(dispatch.featureId, seen.value.headSha.toLowerCase(), seen.value.headRef, "github");
      }
    }
    if (kind === "write" && result.facts !== undefined && result.facts.lifecycle === "completed" && result.facts.errorCode === null
      && result.facts.pushedSha === null && result.claim?.kind === "complete" && dispatch.stepId !== undefined) {
      // Nothing pushed this turn, completion claimed: the step's recorded publication is accepted only if GitHub agrees.
      const identity = publishedIdentity(state, dispatch.stepId);
      if (identity !== null && identity.pullRequestUrl !== null && github !== null) {
        let check = yield* checkPublication(dispatch.repository, { sha: identity.sha, pullRequestUrl: identity.pullRequestUrl });
        if (check === null) {
          const since = publicationWaitingSince.get(dispatchId) ?? deps.now();
          publicationWaitingSince.set(dispatchId, since);
          if (deps.now() - since < PULL_WAIT_MS) return;
          check = { sha: identity.sha, pullRequestUrl: identity.pullRequestUrl, state: "unverified", headSha: null, headRef: null, sameRepository: false, detail: "github_unavailable" };
        }
        result = { ...result, facts: { ...result.facts, publication: check } };
        if (check.state === "open" && check.sameRepository && check.headSha !== null && check.headRef !== null && check.headRef === identity.branch && !sameSha(check.headSha, identity.sha)) {
          // The branch moved outside Board: the coordinator continues from GitHub's head, which reviewers check out by branch.
          yield* links.recordCandidate(dispatch.featureId, check.headSha, check.headRef, "github");
        }
      }
    }
    publicationWaitingSince.delete(dispatchId);
    const gated = yield* gateApproval(state, dispatch, result);
    if (gated !== null) yield* finishWith(dispatch, gated);
  });

  const processCallbacks = (workerId: string) => Effect.gen(function* () {
    const claimed = yield* store.claimCallbacks(workerId, { limit: 100, leaseSeconds: 120 });
    for (const item of claimed) {
      const handled = yield* Effect.gen(function* () {
        const dispatchId = yield* store.findDispatchBySession(item.sessionId);
        if (dispatchId !== null) yield* settleDispatch(dispatchId, item.sessionId);
      }).pipe(Effect.as(true), Effect.catchCause((cause) => Effect.logWarning(`callback ${item.sessionId}#${item.seq}`, cause).pipe(Effect.as(false))));
      // Unacknowledged items return after their lease; reconciliation covers them meanwhile.
      if (handled) yield* quietly("ack callback", store.ackCallback(item.sessionId, item.seq, item.claimToken));
    }
    return claimed.length;
  });

  // ---- Board state ---------------------------------------------------------------------------------------

  /** The owner's own non-empty words only: the bridge's, mirrored and other people's messages are never instructions. */
  const ownerOnly = (replies: readonly MessageView[]) => replies.filter((reply) => isOwnerMessage(config.ownerActors, reply) && reply.text.trim() !== "");

  /**
   * Replies after `cursor` (by position, so clocks never matter), oldest first. The read window holds the latest
   * 100; a cursor older than that is paged forward from, so a busy thread never skips an owner message. Null when
   * the cursor message cannot be read any more.
   */
  const repliesAfter = Effect.fn("repliesAfter")(function* (taskId: string, cursor: string, window: { readonly message: MessageView; readonly replies: readonly MessageView[] }) {
    if (cursor === window.message.id && window.replies.length < 100) return window.replies;
    const index = window.replies.findIndex((reply) => reply.id === cursor);
    if (index >= 0) return window.replies.slice(index + 1);
    const page = yield* boardCall("thread", () => bridge.thread(taskId, { after: cursor, limit: 100 })).pipe(Effect.option);
    return page._tag === "Some" ? page.value.replies : null;
  });

  /**
   * The owner named an existing pull request to continue. Accepted only when GitHub shows it open, in this repository
   * and from a branch of this repository; then it is the feature's work target (no second pull request is opened).
   */
  const selectTarget = Effect.fn("selectTarget")(function* (state: FeatureState, eventId: string, number: number) {
    const url = `https://github.com/${state.repository}/pull/${number}`;
    const refuse = (reply: string) => ({ outcome: "target_refused" as const, reply });
    if (github === null) return refuse("Board cannot verify that pull request (GitHub is not configured); nothing changed.");
    const seen = yield* attempt(github.pullRequest({ repository: state.repository, pullRequestUrl: url }));
    if (!seen.ok) return refuse(`Board could not confirm pull request #${number} with GitHub (${seen.failure.code}); nothing changed.`);
    const pr = seen.value;
    if (pr.state !== "open") return refuse(`Pull request #${number} is ${pr.merged ? "merged" : "closed"}; Board only continues open pull requests. Nothing changed.`);
    if (!sameSha(pr.headRepository, pr.repository) || pr.headRef === "" || !SHA.test(pr.headSha)) return refuse(`Pull request #${number} is not on a branch of ${state.repository}; Board cannot write to it. Nothing changed.`);
    yield* links.recordCandidate(state.id, pr.headSha, pr.headRef, "github");
    const after = yield* submit(state.id, { type: "TargetSelected", actor: config.ownerActor, eventId, pullRequestUrl: url, headSha: pr.headSha.toLowerCase(), branch: pr.headRef, baseBranch: null, at: deps.now() });
    if (!after.ownerEvents.includes(eventId)) return refuse("Board could not apply that selection (the feature changed meanwhile); say status for progress.");
    return { outcome: "target_selected" as const, reply: `Board will continue on pull request #${number} (branch ${pr.headRef}) and will not open another pull request.` };
  });

  const conversation = makeConversation({
    store, links, bridge, ownerActor: config.ownerActor, submit, now: deps.now, dispatchPaused: draining,
    wake: () => { /* The engine's own pass continues; channel callers wake it. */ },
    statusText: (state) => statusText(state).pipe(Effect.map((value) => value.text)),
    selectTarget,
  });

  /**
   * One Board owner message (or batch, keyed by its last message): decided once, the outcome recorded before the
   * reply, the reply idempotent by id. A retry after a crash re-sends the recorded reply and never decides again.
   */
  const boardMessage = Effect.fn("boardMessage")(function* (taskId: string, messageId: string, text: string, phase: "pending" | "feature") {
    const id = `board:${messageId}`;
    const decided = (yield* links.boardMessage(id)) ?? (yield* Effect.gen(function* () {
      const outcome = phase === "pending" ? yield* conversation.handlePending(taskId, text) : yield* conversation.handle(taskId, id, text);
      // Applied by an attempt that died before recording it: say so rather than stay silent.
      const reply = outcome.outcome === "duplicate" && outcome.reply === null
        ? "Received. Board had already applied this message; say status for progress." : outcome.reply;
      return yield* links.recordBoardMessage(id, taskId, phase, outcome.outcome, reply);
    }));
    if (decided.reply !== null) yield* boardCall("reply", () => bridge.reply(taskId, { id: `ack:${id}`, text: clip(redactSecrets(decided.reply!), 9000) }));
    return decided;
  });

  /**
   * Owner replies on Board, each handled once (cursor + coordinator event id), so a blocker answer resumes without
   * a manual unblock and is never replayed. Consecutive answers to one blocker are given together.
   */
  const boardReplies = Effect.fn("boardReplies")(function* (state: FeatureState, link: FeatureLink, thread: { readonly message: MessageView; readonly replies: readonly MessageView[] }) {
    let cursor = link.boardCursor;
    if (cursor === null) {
      // A request that was held continues where its pending conversation stopped, so nothing in between is lost.
      // Otherwise (first sight since upgrade) never replay history; a mirrored block's later answers are still due.
      cursor = (yield* links.pendingCursor(link.taskId))
        ?? (ownerHold(state) !== null && link.blockedGeneration !== null && link.blockedAfter !== null
          ? link.blockedAfter : thread.replies.at(-1)?.id ?? thread.message.id);
      yield* links.setBoardCursor(state.id, cursor);
    }
    const later = yield* repliesAfter(link.taskId, cursor, thread);
    if (later === null) {
      yield* Effect.logWarning(`board cursor of ${state.id} can no longer be read; skipping to the latest message`);
      yield* links.setBoardCursor(state.id, thread.replies.at(-1)?.id ?? thread.message.id);
      return;
    }
    const fresh = ownerOnly(later);
    if (fresh.length === 0) {
      if (later.length > 0) yield* links.setBoardCursor(state.id, later.at(-1)!.id);
      return;
    }
    const free = fresh.every((reply) => parseCommand(reply.text).kind === "text");
    const batches = ownerHold(state) !== null && free && fresh.length > 1
      ? [{ id: fresh.at(-1)!.id, text: clip(fresh.map((reply) => reply.text).join("\n\n"), 20_000) }]
      : fresh.map((reply) => ({ id: reply.id, text: reply.text }));
    for (const batch of batches) {
      yield* boardMessage(link.taskId, batch.id, batch.text, "feature");
      yield* links.setBoardCursor(state.id, batch.id);
    }
    yield* links.setBoardCursor(state.id, later.at(-1)!.id);
  });

  /** Mirror the coordinator's view onto the Board task, and owner actions on Board back into the coordinator. */
  const syncBoard = Effect.fn("syncBoard")(function* (initial: FeatureState, link: FeatureLink) {
    const thread = yield* boardCall("thread", () => bridge.thread(link.taskId, { limit: 100 }));
    const task = thread.message.task;
    if (thread.message.deleted || task === undefined || (task.state === "canceled" && initial.status !== "canceled")) {
      // Only the task's owner or a manager can cancel on Board; the bridge never cancels a live feature itself.
      yield* submit(initial.id, { type: "Cancel", actor: config.ownerActor, eventId: `board-cancel:${link.taskId}` });
      return;
    }
    yield* boardReplies(initial, link, thread);
    const state = (yield* store.loadFeature(initial.id)) ?? initial;
    if (thread.message.labels["repo"] !== state.repository) {
      yield* boardCall("label", () => bridge.label(link.taskId, { set: { repo: state.repository } }));
    }
    if (isFinished(state)) return;
    // Only a genuine owner decision is mirrored as "needs input" on Board. System and operator holds keep the task
    // claimed; the pinned status says what Sortie is doing or that it failed.
    const question = ownerHold(state);
    if (question === null) {
      if (task.state === "blocked" && task.blocked?.kind === "needs_input" && link.blockedGeneration !== null) {
        // The owner answered (on Board, Slack or Linear): the hold this bridge placed is over.
        yield* boardCall("unblock", () => bridge.tasks.unblock(link.taskId));
        yield* boardCall("claim", () => bridge.tasks.claim(link.taskId, { token: claimToken(config.listenerSecret, link.taskId), lease: LEASE_SECONDS }));
        yield* links.clearBlocked(state.id);
      } else if (task.state === "ready" || task.state === "claimed") yield* claimOrRenew(thread.message);
      return;
    }
    if (link.blockedGeneration === null) {
      if (task.state === "ready" || task.state === "claimed") {
        const claim = yield* claimOrRenew(thread.message);
        const text = question.hold?.question?.question ?? question.hold?.reason ?? "Board needs your input.";
        yield* boardCall("block", () => claim.block(clip(text, 900), { kind: "needs_input" }));
      }
      yield* links.markBlocked(state.id, state.version, thread.replies.at(-1)?.id ?? thread.message.id);
      return;
    }
    if (task.state !== "ready" && task.state !== "waiting") return;
    // Unblocked without an answer (answers resume on their own, above): the question still stands.
    const claim = yield* claimOrRenew(thread.message);
    yield* boardCall("block", () => claim.block("Reply in this thread with your answer; Board resumes as soon as you do.", { kind: "needs_input" }));
  });

  /**
   * A blocked implementation that recorded no candidate, whose coder session has since published a PR (late PR, or a
   * row from before handoffs kept artifacts): restore the artifact only. The feature stays blocked.
   */
  const recoverCandidate = Effect.fn("recoverCandidate")(function* (state: FeatureState) {
    const heldWriter = planSteps(state).some((step) => step.spec.kind === "write" && step.status === "held");
    if (state.status !== "blocked" || !heldWriter || state.candidate !== null || github === null) return;
    const at = deps.now();
    if (at - (recoveryCheckedAt.get(state.id) ?? 0) < RECOVERY_INTERVAL_MS) return;
    recoveryCheckedAt.set(state.id, at);
    const previous = previousWriter(state, { repository: state.repository, generation: Number.MAX_SAFE_INTEGER, id: "" });
    if (previous?.sessionId == null) return;
    const view = yield* sortie.get(previous.sessionId).pipe(Effect.option);
    if (view._tag === "None") return;
    const handoff = view.value.handoff;
    const pr = view.value.pullRequest ?? handoff?.pullRequest ?? null;
    const head = handoff?.pushed === true ? handoff.headSha : null;
    if (pr === null || head === null || !SHA.test(head)) return;
    const branch = handoff?.branch || view.value.branch || "";
    if (!(yield* confirmPullRequest(state.repository, pr.url, head, branch))) return;
    if (branch !== "") yield* links.recordCandidate(state.id, head, branch, previous.sessionId);
    yield* submit(state.id, { type: "CandidateRecovered", candidate: { headSha: head, pullRequestUrl: pr.url } });
  });

  const reconcileFeature = Effect.fn("reconcileFeature")(function* (state: FeatureState) {
    for (const id of state.active) {
      const task = state.tasks[id];
      if (task?.status === "running" && task.sessionId !== null) yield* quietly(`session ${id}`, settleDispatch(id, task.sessionId));
    }
    // Backstop for durable timers (a retry whose Wake was lost) and, when enabled, one re-evaluation of legacy holds.
    yield* quietly(`tick ${state.id}`, submit(state.id, { type: "Tick", at: deps.now(), reevaluateLegacy: config.reevaluateLegacy === true }));
    yield* quietly(`recover ${state.id}`, recoverCandidate(state));
    yield* quietly(`publication ${state.id}`, reconcilePublication(state));
    yield* quietly(`reclassify ${state.id}`, reclassifyHolds(state));
    const link = yield* links.byFeature(state.id);
    const current = yield* store.loadFeature(state.id);
    if (link !== null && current !== null) yield* syncBoard(current, link);
  });

  const reconcile = Effect.gen(function* () {
    let after: string | undefined;
    for (let page = 0; page < 1000; page++) {
      const listed = yield* store.listUnfinishedFeatures(after, 100);
      yield* Effect.forEach(listed.features, (state) => quietly(`feature ${state.id}`, reconcileFeature(state).pipe(
        Effect.timeoutOrElse({ duration: FEATURE_TIMEOUT, orElse: () => Effect.fail(new Error("feature reconcile timed out")) }),
      )), { concurrency: 4, discard: true });
      if (listed.nextCursor === null) return;
      after = listed.nextCursor;
    }
  });

  /** Terminal execution does not end the owner's Board conversation. */
  const finishedConversations = Effect.gen(function* () {
    let after: string | undefined;
    for (let page = 0; page < 1000; page++) {
      const listed = yield* store.listFinishedFeatures(after, 100);
      yield* Effect.forEach(listed.features, (state) => quietly(`finished conversation ${state.id}`, Effect.gen(function* () {
        const link = yield* links.byFeature(state.id);
        if (link !== null) yield* syncBoard(state, link);
      }).pipe(Effect.timeoutOrElse({ duration: FEATURE_TIMEOUT, orElse: () => Effect.fail(new Error("finished conversation timed out")) }))), { concurrency: 4, discard: true });
      if (listed.nextCursor === null) return;
      after = listed.nextCursor;
    }
  });

  /** Finished features: complete or cancel their Board task once. */
  const settle = Effect.gen(function* () {
    for (const { featureId, taskId } of yield* links.unsettled) {
      yield* quietly(`settle ${featureId}`, Effect.gen(function* () {
        const state = yield* store.loadFeature(featureId);
        if (state === null) return;
        const thread = yield* boardCall("thread", () => bridge.thread(taskId, { limit: 1 }));
        const task = thread.message.task;
        if (state.status === "reviewed_pr" && task !== undefined && task.state !== "completed" && task.state !== "canceled") {
          // A hold this bridge placed earlier (blocked, then resumed elsewhere) must be lifted before it can complete.
          // Completion needs GitHub's confirmation that this exact head is still the open pull request's.
          const verification = state.candidate === null ? null : yield* verifyCandidate(state, state.candidate);
          if (verification?.tag !== "verified") {
            yield* Effect.logWarning(`not completing ${featureId}: ${verification === null ? "no candidate" : verification.tag === "waiting" ? verification.reason : verification.tag === "moved" ? "the PR head moved; review restarts" : verification.summary}`);
            return;
          }
          if (task.state === "blocked") yield* boardCall("unblock", () => bridge.tasks.unblock(taskId));
          const claim = yield* claimOrRenew(thread.message);
          const candidate = state.candidate;
          yield* boardCall("complete", () => claim.complete(clip(candidate === null ? "Reviewed PR ready." : `Reviewed PR ready: ${candidate.pullRequestUrl} at ${candidate.headSha}. Not merged or deployed.`, 900)));
        }
        if (state.status === "answered" && task !== undefined && task.state !== "completed" && task.state !== "canceled") {
          // An answer has no pull request to verify. The full text is the thread note; this is the task's summary.
          if (task.state === "blocked") yield* boardCall("unblock", () => bridge.tasks.unblock(taskId));
          const claim = yield* claimOrRenew(thread.message);
          yield* boardCall("complete", () => claim.complete(clip(answerOf(state) ?? "Answered. See the thread.", 900)));
        }
        if (state.status === "canceled" && task !== undefined && task.state !== "canceled" && task.state !== "completed") {
          yield* boardCall("cancel", () => bridge.tasks.cancel(taskId, "Canceled by the owner."));
        }
        yield* links.markSettled(featureId);
      }));
    }
  });

  /** One full pass. Safe to run at any time; a second instance is excluded by the store's runtime lock. */
  const pass = (workerId: string) => Effect.gen(function* () {
    if (deployed.agents === null || deps.now() - deployed.checkedAt > 5 * 60_000) yield* quietly("agents", checkAgents);
    // Channel inboxes first: an owner's message is answered even while the rest of the pass is slow.
    for (const extra of extraPasses) yield* quietly("inbox", extra(workerId));
    yield* quietly("callbacks", processCallbacks(workerId));
    yield* quietly("github", watch);
    // Held requests' Board replies before intake, so a repository selection starts in this same pass.
    yield* quietly("held", sweepHeld);
    yield* quietly("pending", pendingReplies);
    yield* quietly("intake", intake);
    yield* quietly("reconcile", reconcile);
    for (let round = 0; round < 5; round++) {
      const ran = yield* runEffects(workerId).pipe(Effect.catchCause((cause) => Effect.logWarning("effects", cause).pipe(Effect.as(0))));
      if (ran === 0) break;
    }
    yield* quietly("finished conversations", finishedConversations);
    yield* quietly("settle", settle);
  });

  return {
    submit, checkAgents, ready, checked, missingAgents: () => deployed.missing, intake, considerTask, begin,
    runEffects, processCallbacks, settleDispatch, reconcile, syncBoard, settle, pass, watch, verifyCandidate,
    /** The shared status projection of a feature, rendered. */
    statusText,
    /** One verified owner message for a Board task, from any channel. */
    converse: conversation.handle,
    /** Run an extra drain (a channel's inbox) at the start of every pass, under the same runtime lock. */
    register: (drain: (workerId: string) => Effect.Effect<unknown, unknown>) => { extraPasses.push(drain); },
  };
};

export type Engine = ReturnType<typeof makeEngine>;
