/** Prompts in, settled turns out. */
import { outcomeOfResult, type SessionErrorCode, type SessionOutcome } from "@sortie/core";
import { addDigest, clamp } from "../Prompt.ts";
import { MAX_PROMPT_CHARS, type SessionRecord, type SessionState, TERMINAL } from "../Record.ts";
import { complete, end, endStop, fail, releaseVm, requeue, stop, STOP_MESSAGE } from "./Ending.ts";
import { command, emit, errorInfo, handoffResult, isDuplicateMessage, OUTCOME_OF, patch, pullRequestChange, remembering, warn } from "./State.ts";

/** Give every waiting prompt to the running agent. */
export const deliverPrompts = (state: SessionState, now: number): SessionState => {
  const { record } = state;
  if (record.status !== "running" || record.nextAgent !== null || record.prompts.length === 0) return state;
  const sent = record.prompts.reduce((acc, text) => command(acc, { _tag: "Prompt", text }), state);
  return patch(sent, {
    prompts: [],
    openPrompts: [...record.openPrompts, ...record.prompts],
    turnStartedAt: record.turnStartedAt ?? now,
    // Behind an open turn it begins when that one settles: the report in hand is that turn's.
    work: record.work === "saved" && record.openPrompts.length === 0 ? "none" : record.work,
    workDueAt: record.finishing === null ? null : record.workDueAt,
    lingerUntil: null,
  });
};

export interface FollowUp {
  readonly text: string;
  readonly messageId?: string | undefined;
  /** When it was said, in the source app's time. */
  readonly at?: number | undefined;
  /** Switches agents, which needs a new VM. */
  readonly handTo?: SessionRecord["agent"] | undefined;
  /** It brought credentials of its own, which the session owes deleting again. */
  readonly credentials?: boolean;
}

export const prompt = (
  state: SessionState,
  message: FollowUp,
  now: number,
): SessionState => {
  if (isDuplicateMessage(state.record, message.messageId)) return state;
  const { record } = state;
  const queued = patch(state, {
    messageIds: remembering(record, message.messageId),
    askedAt: message.at === undefined ? record.askedAt : Math.max(message.at, record.askedAt ?? message.at),
    prompts: [...record.prompts, clamp(message.text, MAX_PROMPT_CHARS)],
    nextAgent: message.handTo ?? record.nextAgent,
    credentialsHeld: record.credentialsHeld || message.credentials === true,
    updatedAt: now,
  });
  if (TERMINAL.has(record.status)) return requeue(queued, now);
  // The VM was kept for its work alone; only a new one can answer.
  if (record.runnerDead) {
    return end(
      queued,
      { status: "failed", outcome: "failed", error: errorInfo("runner_failed", record.summary), resume: true },
      now,
    );
  }
  return settle(deliverPrompts(queued, now), now);
};

const FATAL: ReadonlySet<SessionErrorCode> = new Set([
  "rate_limited",
  "claude_auth_expired",
  "claude_auth_mismatch",
  "needs_credentials",
  "budget_exhausted",
]);

export const announceRisk = (state: SessionState): SessionState =>
  state.record.riskAnnounced
    ? state
    : warn(
        patch(state, { riskAnnounced: true }),
        state.record.runnerDead
          ? "The agent's process ended and its work could neither be pushed nor stored. The VM is kept until its time limit; a message or a stop deletes it."
          : "The work could neither be pushed nor stored. The VM is kept until its time limit; send a message to try again.",
      );

/** The head turn is over and everything it owes is known: report it and decide what is next. */
export const finishTurn = (state: SessionState, now: number): SessionState => {
  const { record } = state;
  const turn = record.finishing;
  if (turn === null) return state;
  const [promptText = "", ...open] = record.openPrompts;
  const saved = record.work === "saved";
  const finished: SessionState = {
    digests: addDigest(state.digests, { prompt: promptText, finalText: turn.text, headSha: record.headSha, at: now }),
    record: {
      ...record,
      finishing: null,
      openPrompts: open,
      turnStartedAt: open.length > 0 ? now : null,
      workDueAt: null,
      riskAnnounced: saved ? false : record.riskAnnounced,
      work: saved && open.length > 0 ? "none" : record.work,
      summary: turn.text,
      structured: turn.structured,
      updatedAt: now,
    },
  };
  const code = turn.code;
  const message = turn.text.trim() || "The agent stopped with an error.";
  if (turn.isError && saved && code !== null && FATAL.has(code)) {
    // The next turn has not begun: nothing of it can be lost.
    return fail(patch(finished, { work: "saved" }), code, message, now);
  }
  const idle = open.length === 0 && record.prompts.length === 0;
  if (turn.isError && saved && idle && record.limits.lingerSeconds === 0) {
    return fail(finished, code ?? "runner_failed", message, now);
  }
  const error = turn.isError ? errorInfo(code ?? "runner_failed", message) : null;
  const outcome: SessionOutcome = turn.isError ? ((code && OUTCOME_OF[code]) ?? "failed") : outcomeOfResult(turn.structured);
  const told = emit(finished, {
    _tag: "TurnCompleted",
    text:
      record.pullRequest && !turn.isError && !turn.text.includes(record.pullRequest.url)
        ? `${turn.text}\n\nPull request: ${record.pullRequest.url}`
        : turn.text,
    isError: turn.isError,
    handoff: handoffResult(
      finished.record,
      outcome,
      saved ? error : errorInfo("work_at_risk", "The work could not be pushed or stored."),
      now,
      turn.models ?? null,
    ),
  });
  // Later results of this session update the pull request; they never say it was opened again.
  const change = pullRequestChange(finished.record).pullRequestChange;
  const reported = patch(told, {
    ...(told.record.pullRequest !== null ? { pullRequestReported: true } : {}),
    ...(change === undefined ? {} : { lastPullRequestChange: change }),
  });
  if (!saved) return deliverPrompts(announceRisk(reported), now);
  const over = record.costUsd >= record.limits.maxBudgetUsd;
  if (open.length > 0) return over ? stop(reported, "budget_exhausted", now) : reported;
  if (reported.record.nextAgent !== null) return requeue(releaseVm(reported, now, true), now);
  if (reported.record.prompts.length > 0) {
    return over
      ? fail(reported, "budget_exhausted", STOP_MESSAGE.budget_exhausted(record), now)
      : deliverPrompts(reported, now);
  }
  return record.limits.lingerSeconds > 0 && !over
    ? patch(reported, { lingerUntil: now + record.limits.lingerSeconds * 1000 })
    : complete(reported, now);
};

/** The first attempt at the pull request has not come back yet. */
const pullPending = ({ pull }: SessionRecord): boolean =>
  pull.state === "due" && pull.attempts === 0 && pull.limitedUntil === undefined;

export const workKnown = (record: SessionRecord): boolean => record.work === "saved" || record.work === "at_risk";

/** Move on as far as what is known allows. */
export const settle = (state: SessionState, now: number): SessionState => {
  const { record } = state;
  if (record.status === "stopping" && record.stop !== null) {
    return record.finishing !== null && record.work === "saved" && !pullPending(record)
      ? endStop(state, record.stop.reason, now)
      : state;
  }
  if (record.status !== "running") return state;
  if (record.finishing !== null) {
    return workKnown(record) && !pullPending(record) ? finishTurn(state, now) : state;
  }
  // Idle: a handover needs a new VM, and a late rescue ends a kept one.
  if (record.openPrompts.length > 0 || record.work !== "saved" || record.lingerUntil !== null && record.nextAgent === null) {
    return state;
  }
  if (record.nextAgent !== null) return requeue(releaseVm(state, now, true), now);
  return record.riskAnnounced ? complete(state, now) : state;
};
