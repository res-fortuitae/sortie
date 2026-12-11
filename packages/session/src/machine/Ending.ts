/** How a run ends, and what is said of work that ends with it. */
import { outcomeOfResult, type SessionErrorCode, type SessionErrorInfo, type SessionOutcome, type StopRequested } from "@sortie/core";
import { formatDuration, Timing } from "../Limits.ts";
import { addDigest } from "../Prompt.ts";
import { type SessionRecord, type SessionState, type StopReason, TERMINAL } from "../Record.ts";
import { command, emit, endingPullRequestChange, errorInfo, handoffResult, isDuplicateMessage, OUTCOME_OF, patch, remembering, whereWorkIs } from "./State.ts";

export const requeue = (state: SessionState, now: number): SessionState =>
  patch(state, { status: "queued", queue: { notBefore: now, announced: null }, endedAt: null, updatedAt: now });

/** Give up the VM: from here it only has to be deleted, and its bearer is dead. */
export const releaseVm = (state: SessionState, now: number, keepUndelivered: boolean): SessionState => {
  const { record } = state;
  // Open prompts whose command the runner never acknowledged were never acted on.
  const unacknowledged = record.commands.filter((entry) => entry.command._tag === "Prompt").length;
  const boundary = Math.max(0, record.openPrompts.length - unacknowledged);
  const interrupted = record.openPrompts.slice(0, boundary);
  const undelivered = record.openPrompts.slice(boundary);
  const digests =
    interrupted.length === 0
      ? state.digests
      : addDigest(state.digests, {
          prompt: interrupted.join("\n\n"),
          finalText: record.finishing?.text ?? "(interrupted)",
          headSha: record.headSha,
          at: now,
        });
  return patch({ ...state, digests }, {
    vm: null,
    provision: null,
    tokenHash: null,
    deletions: record.vm
      ? [
          ...record.deletions,
          { sandboxId: record.vm.sandboxId, operationId: null, accepted: false, attempts: 0, nextAt: now },
        ]
      : record.deletions,
    prompts: keepUndelivered ? [...undelivered, ...record.prompts] : [],
    openPrompts: [],
    turnStartedAt: null,
    finishing: null,
    work: "saved",
    workDueAt: null,
    riskAnnounced: false,
    runnerDead: false,
    lingerUntil: null,
    stop: null,
    commands: [],
    silentSince: null,
    runnerSeq: 0,
    cleanupAt: now,
    updatedAt: now,
  });
};

interface Ending {
  readonly status: "completed" | "failed" | "stopped";
  readonly outcome: SessionOutcome;
  readonly error: SessionErrorInfo | null;
  /** Prompts that came too late for this VM start another one. */
  readonly resume: boolean;
}

/** What is lost when the VM goes now; `null`: nothing that was not saved. */
const lostWork = (record: SessionRecord): string | null => {
  if (record.vm === null || !record.push) return null;
  if (record.work === "at_risk" || record.work === "pending") {
    return "Work that could not be pushed or stored was lost with its VM.";
  }
  return record.work === "none" && record.openPrompts.length > 0
    ? "What the agent did since its last push was lost with its VM."
    : null;
};

export const end = (state: SessionState, ending: Ending, now: number): SessionState => {
  const { record } = state;
  const lost = lostWork(record);
  const error =
    lost === null
      ? ending.error
      : errorInfo("work_at_risk", `${ending.error ? `${ending.error.message} ` : ""}${lost}`);
  const told = handoffResult(record, ending.outcome, error, now);
  const change = endingPullRequestChange(record);
  const { pullRequestChange: _turn, ...rest } = told;
  const handoff = change === undefined ? rest : { ...rest, pullRequestChange: change };
  const reported = emit(
    patch(state, { status: ending.status, handoff, error, endedAt: now }),
    ending.status === "completed"
      ? { _tag: "Completed", handoff }
      : ending.status === "stopped"
        ? { _tag: "Stopped", handoff }
        : { _tag: "Failed", handoff },
  );
  const released = releaseVm(reported, now, true);
  return ending.resume && released.record.prompts.length > 0 ? requeue(released, now) : released;
};

export const fail = (state: SessionState, code: SessionErrorCode, message: string, now: number): SessionState =>
  end(
    state,
    { status: "failed", outcome: OUTCOME_OF[code] ?? "failed", error: errorInfo(code, message), resume: false },
    now,
  );

export const complete = (state: SessionState, now: number): SessionState =>
  end(state, { status: "completed", outcome: outcomeOfResult(state.record.structured), error: null, resume: true }, now);

export const STOP_MESSAGE: Record<Exclude<StopReason, "user">, (record: SessionRecord) => string> = {
  session_timeout: (record) => `Time limit (${formatDuration(record.limits.maxSessionSeconds)}) reached.`,
  turn_timeout: (record) => `The turn ran longer than ${formatDuration(record.limits.maxTurnSeconds)} and was stopped.`,
  budget_exhausted: (record) => `The session's budget of $${record.limits.maxBudgetUsd.toFixed(2)} is used up.`,
  rate_limited: () => "Claude's usage limit was reached.",
};

const STOP_CODE: Record<Exclude<StopReason, "user">, SessionErrorCode> = {
  session_timeout: "session_timeout",
  turn_timeout: "turn_timeout",
  budget_exhausted: "budget_exhausted",
  rate_limited: "rate_limited",
};

export const endStop = (state: SessionState, reason: StopReason, now: number): SessionState => {
  const { record } = state;
  if (reason === "user") {
    const text = record.finishing?.text.trim() ?? "";
    const summary = text.length > 0 && text !== "Stopped." ? text : `Stopped. ${whereWorkIs(record)}`;
    return end(
      patch(state, { summary }),
      { status: "stopped", outcome: "stopped", error: null, resume: true },
      now,
    );
  }
  const message = `${STOP_MESSAGE[reason](record)} ${whereWorkIs(record)} Send a message to continue.`;
  return end(
    state,
    {
      status: "failed",
      outcome: OUTCOME_OF[STOP_CODE[reason]] ?? "failed",
      error: errorInfo(STOP_CODE[reason], message),
      resume: reason === "session_timeout" || reason === "turn_timeout",
    },
    now,
  );
};

/** A user's (or timer's) stop. Idempotent; a terminal session is left alone. */
export const stop = (state: SessionState, reason: StopReason, now: number): SessionState => {
  const { record } = state;
  if (TERMINAL.has(record.status)) return state;
  const cleared = reason === "user" ? patch(state, { prompts: [], nextAgent: null }) : state;
  // Nobody is left to save anything.
  if (record.runnerDead) return endStop(cleared, reason, now);
  if (record.status === "stopping") {
    // Told that the work is nowhere else, they asked again.
    const insisted =
      reason === "user" && record.work === "at_risk" && record.stop !== null && now >= record.stop.requestedAt + Timing.stopGraceMs;
    return insisted ? endStop(cleared, "user", now) : cleared;
  }
  // Nothing has run yet, or everything is saved and nothing runs.
  const nothingToSave =
    record.status !== "running" ||
    (record.openPrompts.length === 0 && record.finishing === null && record.work === "saved");
  if (nothingToSave) {
    return reason === "user"
      ? endStop(cleared, "user", now)
      : record.status === "running"
        ? complete(cleared, now)
        : endStop(cleared, reason, now);
  }
  return command(
    patch(cleared, {
      status: "stopping",
      stop: { reason, requestedAt: now, graceUntil: now + Timing.stopGraceMs },
      lingerUntil: null,
      updatedAt: now,
    }),
    { _tag: "Stop" },
  );
};

/** A stop from the source app: a repeat, or one asked before the newest message, stops nothing. */
export const stopRequested = (
  state: SessionState,
  request: Pick<StopRequested, "messageId" | "at">,
  now: number,
): SessionState => {
  const id = request.messageId === undefined ? undefined : `stop:${request.messageId}`;
  if (isDuplicateMessage(state.record, id)) return state;
  const noted = patch(state, { messageIds: remembering(state.record, id) });
  const { askedAt } = state.record;
  const late = request.at !== undefined && askedAt !== null && request.at < askedAt;
  return late ? noted : stop(noted, "user", now);
};

/** The credential a session lacked may be there now. */
export const revive = (state: SessionState, now: number): SessionState => {
  const { record } = state;
  if (record.status === "queued") return patch(state, { queue: { ...record.queue, notBefore: now } });
  const lacking = record.error?.code === "needs_credentials" || record.error?.code === "claude_auth_expired";
  return record.status === "failed" && lacking ? requeue(state, now) : state;
};
