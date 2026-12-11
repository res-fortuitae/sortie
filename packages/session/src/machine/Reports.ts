/** What effects outside the VM came to, and what the requester is told. */
import type { McpDecision, PullRequestRef } from "@sortie/core";
import { backoff, Timing } from "../Limits.ts";
import { clamp } from "../Prompt.ts";
import { LIVE, type SessionState, TERMINAL } from "../Record.ts";
import { emit, isDuplicateMessage, patch, remembering, warn } from "./State.ts";
import { settle } from "./Turns.ts";

export const pullOpened = (state: SessionState, pullRequest: PullRequestRef, now: number): SessionState =>
  state.record.pullRequest !== null
    ? state
    : settle(
        emit(patch(state, { pullRequest, pull: { state: "idle", attempts: state.record.pull.attempts, nextAt: 0 } }), {
          _tag: "Link",
          label: `Pull request #${pullRequest.number}`,
          url: pullRequest.url,
        }),
        now,
      );

export interface PullFailure {
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number | undefined;
}

export const pullFailed = (state: SessionState, failure: PullFailure, now: number): SessionState => {
  const { pull, endedAt, branch } = state.record;
  const limited = failure.retryable && failure.retryAfterMs !== undefined;
  const attempts = pull.attempts + (limited ? 0 : 1);
  const nextAt =
    now + Math.max(backoff(Timing.pullBackoffMs, limited ? attempts : attempts - 1), Math.ceil(failure.retryAfterMs ?? 0));
  // Never later than the session is remembered.
  return failure.retryable && attempts < Timing.maxPullAttempts && nextAt < (endedAt ?? now) + Timing.retentionMs
    ? settle(patch(state, { pull: { state: "due", attempts, nextAt, ...(limited ? { limitedUntil: nextAt } : {}) } }), now)
    : settle(
        warn(
          patch(state, { pull: { state: "gave_up", attempts, nextAt: 0 } }),
          `The pull request could not be opened: ${clamp(failure.message, 300)}. The work is on \`${branch}\`.`,
        ),
        now,
      );
};

export const slotHeld = (state: SessionState, held: boolean): SessionState => patch(state, { slotHeld: held });
/** The branch's write lease is this session's, at `generation`. */
export const leaseHeld = (state: SessionState, generation: number): SessionState =>
  patch(state, { lease: { generation, released: false }, leaseWaitSince: null });
/** Given back: only a terminal session's (its bearer authorizes nothing any more). */
export const leaseReleased = (state: SessionState): SessionState =>
  TERMINAL.has(state.record.status) && state.record.lease
    ? patch(state, { lease: { ...state.record.lease, released: true } })
    : state;
export const credentialsRemoved = (state: SessionState): SessionState => patch(state, { credentialsHeld: false });
export const cooldownRecorded = (state: SessionState): SessionState => patch(state, { cooldownDue: null });
export const cleanupRetry = (state: SessionState, now: number): SessionState =>
  patch(state, { cleanupAt: now + Timing.storeRetryMs });
export const flushed = (state: SessionState): SessionState => patch(state, { pendingEvents: [] });
export const touched = (state: SessionState, now: number): SessionState => patch(state, { updatedAt: now });

export interface McpCall {
  readonly server: string;
  readonly tool: string;
  readonly decision: McpDecision;
}

/** For the event log; a session without a VM has nobody calling. */
export const mcpCalled = (state: SessionState, calls: ReadonlyArray<McpCall>): SessionState =>
  LIVE.has(state.record.status)
    ? calls.reduce(
        (acc, { server, tool, decision }) => emit(acc, { _tag: "McpCall", server, tool: clamp(tool, 128), decision }),
        state,
      )
    : state;

/** Told once per session. */
export const warnExpiry = (state: SessionState, text: string): SessionState =>
  state.record.expiryAnnounced ? state : warn(patch(state, { expiryAnnounced: true }), text);

/** A prompt that was not taken; told once per message. */
export const refusePrompt = (state: SessionState, messageId: string | undefined, text: string): SessionState =>
  isDuplicateMessage(state.record, messageId)
    ? state
    : warn(patch(state, { messageIds: remembering(state.record, messageId) }), text);

export const askForKey = (state: SessionState, url: string, text: string): SessionState =>
  emit(state, { _tag: "AuthRequired", url, providerName: "Anthropic", text, userId: state.record.requesterId });
