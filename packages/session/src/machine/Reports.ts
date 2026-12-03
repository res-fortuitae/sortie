/** What effects outside the VM came to, and what the requester is told. */
import type { McpDecision, PullRequestRef } from "@sortie/core";
import { backoff, Timing } from "../Limits.ts";
import { clamp } from "../Prompt.ts";
import { LIVE, type SessionState } from "../Record.ts";
import { emit, isDuplicateMessage, patch, remembering, warn } from "./State.ts";
import { settle } from "./Turns.ts";

export const pullOpened = (state: SessionState, pullRequest: PullRequestRef, now: number): SessionState =>
  state.record.pullRequest !== null
    ? state
    : settle(
        emit(patch(state, { pullRequest, pull: { ...state.record.pull, state: "idle" } }), {
          _tag: "Link",
          label: `Pull request #${pullRequest.number}`,
          url: pullRequest.url,
        }),
        now,
      );

export const pullFailed = (state: SessionState, message: string, retryable: boolean, now: number): SessionState => {
  const attempts = state.record.pull.attempts + 1;
  return retryable && attempts < Timing.maxPullAttempts
    ? settle(
        patch(state, { pull: { state: "due", attempts, nextAt: now + backoff(Timing.pullBackoffMs, attempts - 1) } }),
        now,
      )
    : settle(
        warn(
          patch(state, { pull: { state: "gave_up", attempts, nextAt: 0 } }),
          `The pull request could not be opened: ${clamp(message, 300)}. The work is on \`${state.record.branch}\`.`,
        ),
        now,
      );
};

export const slotHeld = (state: SessionState, held: boolean): SessionState => patch(state, { slotHeld: held });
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
