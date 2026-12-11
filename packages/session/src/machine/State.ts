/** Building blocks every transition is made of. */
import type { ControlCommand, HandoffResult, ModelObservation, SessionErrorCode, SessionErrorInfo, SessionEventBody, SessionOutcome } from "@sortie/core";
import { MAX_MESSAGE_IDS, type SessionRecord, type SessionState } from "../Record.ts";

export const patch = (state: SessionState, changes: Partial<SessionRecord>): SessionState => ({
  ...state,
  record: { ...state.record, ...changes },
});

export const emit = (state: SessionState, body: SessionEventBody): SessionState => {
  const seq = state.record.eventSeq + 1;
  return patch(state, { eventSeq: seq, pendingEvents: [...state.record.pendingEvents, { seq, body }] });
};

export const warn = (state: SessionState, text: string): SessionState => emit(state, { _tag: "Warning", text });

export const command = (state: SessionState, value: ControlCommand): SessionState => {
  const seq = state.record.commandSeq + 1;
  return patch(state, { commandSeq: seq, commands: [...state.record.commands, { seq, command: value }] });
};

export const errorInfo = (code: SessionErrorCode, message: string): SessionErrorInfo => ({ code, message });

export const credentialOf = (record: Pick<SessionRecord, "auth" | "source" | "tenantId">): string =>
  record.auth !== "api_key" ? "claude" : `api_key:${record.source}:${record.tenantId}`;

export const handoffResult = (
  record: SessionRecord,
  outcome: SessionOutcome,
  error: SessionErrorInfo | null,
  now: number,
  models: ModelObservation | null = record.models ?? null,
): HandoffResult => ({
  outcome,
  agent: record.agent,
  summary: record.summary,
  repo: record.repo,
  branch: record.branch,
  headSha: record.headSha,
  commits: record.commits,
  pushed: record.pushed,
  pullRequest: record.pullRequest,
  rescue: record.rescue,
  structured: record.structured,
  cost: { usd: record.costUsd, turns: record.turns, estimated: record.auth !== "api_key" },
  durationSeconds: Math.round((now - (record.startedAt ?? record.createdAt)) / 1000),
  vms: record.provisions,
  error,
  canHandOffTo: record.handoffs,
  ...(models === null ? {} : { models }),
  ...(record.inspected === undefined || record.inspected === null ? {} : { inspected: record.inspected }),
  ...pullRequestChange(record),
});

/** The end of a session repeats what its last turn said, unless the pull request came after that turn. */
export const endingPullRequestChange = (record: SessionRecord): HandoffResult["pullRequestChange"] | undefined => {
  const last = record.lastPullRequestChange;
  if (last === undefined || (last === "none" && record.pullRequest !== null)) return pullRequestChange(record).pullRequestChange;
  return last;
};

/**
 * What this result says happened to the pull request: opened by this session and not reported before (`created`),
 * already open (`existing`), or none. Unknown (a pull request from before this was tracked) says nothing.
 */
export const pullRequestChange = (record: SessionRecord): Pick<HandoffResult, "pullRequestChange"> => {
  const pull = record.pullRequest;
  if (pull === null) return { pullRequestChange: "none" };
  if (record.pullRequestReported === true || pull.origin === "existing") return { pullRequestChange: "existing" };
  return pull.origin === "created" ? { pullRequestChange: "created" } : {};
};

/** The session branch, for messages. */
export const whereWorkIs = (record: SessionRecord): string =>
  record.pullRequest
    ? `Work so far is in ${record.pullRequest.url}.`
    : record.pushed
      ? `Work so far is on \`${record.branch}\`.`
      : "Nothing was pushed.";

export const OUTCOME_OF: Partial<Record<SessionErrorCode, SessionOutcome>> = {
  budget_exhausted: "budget_exhausted",
  rate_limited: "rate_limited",
  session_timeout: "timed_out",
  turn_timeout: "timed_out",
  vm_lost: "vm_lost",
};

export const silent = (record: SessionRecord) => record.status === "running" || record.status === "stopping";

export const isDuplicateMessage = (record: SessionRecord, messageId: string | undefined): boolean =>
  messageId !== undefined && record.messageIds.includes(messageId);

export const remembering = (record: SessionRecord, messageId: string | undefined): SessionRecord["messageIds"] =>
  messageId === undefined ? record.messageIds : [...record.messageIds, messageId].slice(-MAX_MESSAGE_IDS);
