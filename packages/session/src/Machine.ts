/**
 * Every decision about a session, as pure functions `(state, …, now) → state`.
 *
 *   queued ─▶ provisioning ─▶ running ─▶ (stopping) ─▶ completed | failed | stopped
 *     ▲                                                            │
 *     └────────────────────── prompt (a new VM) ───────────────────┘
 *
 * A transition only records what must happen; `dueWork` derives the effects
 * still owed from the record alone, so an engine restarted at any point picks
 * up exactly where the last committed transition left off.
 */
import type {
  AgentBundle,
  ControlCommand,
  HandoffResult,
  McpDecision,
  PullRequestRef,
  RepoRef,
  RunnerEvent,
  SandboxDeletion,
  SandboxId,
  SessionErrorCode,
  SessionErrorInfo,
  SessionEventBody,
  SessionKey,
  SessionOutcome,
  SessionStarted,
} from "@sortie/core";
import { backoff, type EffectiveLimits, formatDuration, Timing } from "./Limits.ts";
import { addDigest, branchName, clamp } from "./Prompt.ts";
import {
  LIVE,
  MAX_MESSAGE_IDS,
  MAX_PROMPT_CHARS,
  MAX_TEXT_CHARS,
  type SessionRecord,
  type SessionState,
  type StopReason,
  TERMINAL,
} from "./Record.ts";

// ── building blocks ────────────────────────────────────────────────────────

const patch = (state: SessionState, changes: Partial<SessionRecord>): SessionState => ({
  ...state,
  record: { ...state.record, ...changes },
});

const emit = (state: SessionState, body: SessionEventBody): SessionState => {
  const seq = state.record.eventSeq + 1;
  return patch(state, { eventSeq: seq, pendingEvents: [...state.record.pendingEvents, { seq, body }] });
};

const warn = (state: SessionState, text: string): SessionState => emit(state, { _tag: "Warning", text });

const command = (state: SessionState, value: ControlCommand): SessionState => {
  const seq = state.record.commandSeq + 1;
  return patch(state, { commandSeq: seq, commands: [...state.record.commands, { seq, command: value }] });
};

export const credentialOf = (record: Pick<SessionRecord, "auth" | "source" | "tenantId">): string =>
  record.auth === "subscription" ? "claude" : `api_key:${record.source}:${record.tenantId}`;

const errorInfo = (code: SessionErrorCode, message: string): SessionErrorInfo => ({ code, message });

const handoffResult = (
  record: SessionRecord,
  outcome: SessionOutcome,
  error: SessionErrorInfo | null,
  now: number,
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
  cost: { usd: record.costUsd, turns: record.turns, estimated: record.auth === "subscription" },
  durationSeconds: Math.round((now - (record.startedAt ?? record.createdAt)) / 1000),
  vms: record.provisions,
  error,
  canHandOffTo: record.handoffs,
});

/** The session branch, for messages. */
const whereWorkIs = (record: SessionRecord): string =>
  record.pullRequest
    ? `Work so far is in ${record.pullRequest.url}.`
    : record.pushed
      ? `Work so far is on \`${record.branch}\`.`
      : "Nothing was pushed.";

const OUTCOME_OF: Partial<Record<SessionErrorCode, SessionOutcome>> = {
  budget_exhausted: "budget_exhausted",
  rate_limited: "rate_limited",
  session_timeout: "timed_out",
  turn_timeout: "timed_out",
  vm_lost: "vm_lost",
};

// ── creation ───────────────────────────────────────────────────────────────

export interface NewSession {
  readonly key: SessionKey;
  readonly event: SessionStarted;
  readonly bundle: AgentBundle;
  readonly repo: RepoRef;
  readonly limits: EffectiveLimits;
  readonly origin: string;
}

export const create = ({ key, event, bundle, repo, limits, origin }: NewSession, now: number): SessionState => ({
  digests: [],
  record: {
    key,
    source: event.source,
    tenantId: event.tenantId,
    externalSessionId: event.externalSessionId,
    requesterId: event.requester.id,
    origin,
    meta: event.meta,
    metadata: event.metadata ?? {},
    depth: event.depth ?? 0,
    agent: bundle.spec.name,
    environment: bundle.spec.environment,
    auth: bundle.spec.auth,
    push: bundle.spec.git.push,
    openPullRequest: bundle.spec.git.openPullRequest,
    handoffs: bundle.spec.handoffs,
    mcp: bundle.spec.mcp,
    repo,
    branch: branchName(event.task, event.externalSessionId),
    limits,
    status: "queued",
    queue: { notBefore: now, announced: null },
    provisions: 0,
    provision: null,
    vm: null,
    tokenHash: null,
    prompts: [],
    nextAgent: null,
    messageIds: event.messageId === undefined ? [] : [event.messageId],
    openPrompts: [],
    turnStartedAt: null,
    finishing: null,
    work: "saved",
    workDueAt: null,
    rescueFailed: false,
    riskAnnounced: false,
    lingerUntil: null,
    stop: null,
    runnerSeq: 0,
    commandSeq: 0,
    commands: [],
    lastFrameAt: now,
    silentSince: null,
    costUsd: 0,
    vmCostUsd: 0,
    turns: 0,
    vmTurns: 0,
    summary: "",
    structured: null,
    headSha: null,
    commits: 0,
    pushed: false,
    rescue: null,
    pullRequest: null,
    pull: { state: "idle", attempts: 0, nextAt: 0 },
    deletions: [],
    slotHeld: false,
    credentialsHeld: true,
    cooldownDue: null,
    cleanupAt: now,
    eventSeq: 0,
    pendingEvents: [],
    expiryAnnounced: false,
    createdAt: now,
    startedAt: null,
    updatedAt: now,
    endedAt: null,
    error: null,
    handoff: null,
  },
});

/** May a session of an agent with these `handoffs` be handed to `target`? */
export const canHandOffTo = (from: { readonly handoffs: ReadonlyArray<string> }, target: string): boolean =>
  from.handoffs.includes(target);

/** The next VM runs as `bundle`'s agent. */
export const switchAgent = (state: SessionState, bundle: AgentBundle, limits: EffectiveLimits): SessionState =>
  patch(state, {
    agent: bundle.spec.name,
    auth: bundle.spec.auth,
    push: bundle.spec.git.push,
    openPullRequest: bundle.spec.git.openPullRequest,
    handoffs: bundle.spec.handoffs,
    mcp: bundle.spec.mcp,
    limits,
    nextAgent: null,
  });

// ── ending ─────────────────────────────────────────────────────────────────

const requeue = (state: SessionState, now: number): SessionState =>
  patch(state, { status: "queued", queue: { notBefore: now, announced: null }, endedAt: null, updatedAt: now });

/** Give up the VM: from here it only has to be deleted, and its bearer is dead. */
const releaseVm = (state: SessionState, now: number, keepUndelivered: boolean): SessionState => {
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

const end = (state: SessionState, ending: Ending, now: number): SessionState => {
  const { record } = state;
  const risk = record.work === "at_risk" || record.work === "pending";
  const error =
    risk && record.vm !== null
      ? errorInfo("work_at_risk", `${ending.error ? `${ending.error.message} ` : ""}Work that could not be pushed or stored was lost with its VM.`)
      : ending.error;
  const handoff = handoffResult(record, ending.outcome, error, now);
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

const complete = (state: SessionState, now: number): SessionState =>
  end(state, { status: "completed", outcome: "completed", error: null, resume: true }, now);

const STOP_MESSAGE: Record<Exclude<StopReason, "user">, (record: SessionRecord) => string> = {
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

const endStop = (state: SessionState, reason: StopReason, now: number): SessionState => {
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
  if (record.status === "stopping") return cleared;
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

// ── prompts ────────────────────────────────────────────────────────────────

/** Give every waiting prompt to the running agent. */
const deliverPrompts = (state: SessionState, now: number): SessionState => {
  const { record } = state;
  if (record.status !== "running" || record.nextAgent !== null || record.prompts.length === 0) return state;
  const sent = record.prompts.reduce((acc, text) => command(acc, { _tag: "Prompt", text }), state);
  return patch(sent, {
    prompts: [],
    openPrompts: [...record.openPrompts, ...record.prompts],
    turnStartedAt: record.turnStartedAt ?? now,
    work: record.work === "saved" && record.finishing === null ? "none" : record.work,
    workDueAt: record.finishing === null ? null : record.workDueAt,
    lingerUntil: null,
  });
};

export const isDuplicateMessage = (record: SessionRecord, messageId: string | undefined): boolean =>
  messageId !== undefined && record.messageIds.includes(messageId);

export interface FollowUp {
  readonly text: string;
  readonly messageId?: string | undefined;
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
    messageIds:
      message.messageId === undefined
        ? record.messageIds
        : [...record.messageIds, message.messageId].slice(-MAX_MESSAGE_IDS),
    prompts: [...record.prompts, clamp(message.text, MAX_PROMPT_CHARS)],
    nextAgent: message.handTo ?? record.nextAgent,
    credentialsHeld: record.credentialsHeld || message.credentials === true,
    updatedAt: now,
  });
  if (TERMINAL.has(record.status)) return requeue(queued, now);
  return settle(deliverPrompts(queued, now), now);
};

// ── settling a turn ────────────────────────────────────────────────────────

const FATAL: ReadonlySet<SessionErrorCode> = new Set([
  "rate_limited",
  "claude_auth_expired",
  "claude_auth_mismatch",
  "needs_credentials",
  "budget_exhausted",
]);

const announceRisk = (state: SessionState): SessionState =>
  state.record.riskAnnounced
    ? state
    : warn(
        patch(state, { riskAnnounced: true }),
        "The work could neither be pushed nor stored. The VM is kept until its time limit; send a message to try again.",
      );

/** The head turn is over and everything it owes is known: report it and decide what is next. */
const finishTurn = (state: SessionState, now: number): SessionState => {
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
  if (turn.isError && saved && code !== null && FATAL.has(code)) return fail(finished, code, message, now);
  const idle = open.length === 0 && record.prompts.length === 0;
  if (turn.isError && saved && idle && record.limits.lingerSeconds === 0) {
    return fail(finished, code ?? "runner_failed", message, now);
  }
  const error = turn.isError ? errorInfo(code ?? "runner_failed", message) : null;
  const outcome: SessionOutcome = turn.isError ? ((code && OUTCOME_OF[code]) ?? "failed") : "completed";
  const reported = emit(finished, {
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
    ),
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
const pullPending = (record: SessionRecord): boolean => record.pull.state === "due" && record.pull.attempts === 0;

const workKnown = (record: SessionRecord): boolean => record.work === "saved" || record.work === "at_risk";

/** Move on as far as what is known allows. */
const settle = (state: SessionState, now: number): SessionState => {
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

// ── runner frames ──────────────────────────────────────────────────────────

export interface Frame {
  readonly event: RunnerEvent;
  readonly seq?: number | undefined;
  readonly ack?: number | undefined;
}

/** Cumulative per VM; a lower value is a fresh running total. */
const accrue = (total: number, last: number, reported: number): readonly [total: number, last: number] => {
  const value = Number.isFinite(reported) ? Math.max(0, reported) : 0;
  return [total + (value >= last ? value - last : value), value];
};

const usage = (state: SessionState, costUsd: number, numTurns: number): SessionState => {
  const [cost, vmCost] = accrue(state.record.costUsd, state.record.vmCostUsd, costUsd);
  const [turns, vmTurns] = accrue(state.record.turns, state.record.vmTurns, Math.round(numTurns));
  return patch(state, { costUsd: cost, vmCostUsd: vmCost, turns, vmTurns });
};

const cooldownUntil = (resetsAt: number | undefined, now: number): number =>
  resetsAt !== undefined && resetsAt > now
    ? Math.min(resetsAt, now + Timing.cooldownMaxMs)
    : now + Timing.cooldownDefaultMs;

const onEvent = (state: SessionState, event: RunnerEvent, now: number): SessionState => {
  const { record } = state;
  switch (event._tag) {
    case "Hello":
      return record.status === "provisioning" ? started(state, now) : state;
    case "Heartbeat":
      return state;
    case "Thought":
      return emit(state, { _tag: "Thought", text: clamp(event.text, MAX_TEXT_CHARS), ephemeral: event.ephemeral });
    case "Action":
      return emit(state, {
        _tag: "Action",
        tool: event.tool,
        parameter: clamp(event.parameter, MAX_TEXT_CHARS),
        ...(event.result === undefined ? {} : { result: clamp(event.result, MAX_TEXT_CHARS) }),
      });
    case "Usage": {
      const counted = usage(state, event.costUsd, event.numTurns);
      return record.status === "running" &&
        record.finishing === null &&
        record.openPrompts.length > 0 &&
        counted.record.costUsd >= record.limits.maxBudgetUsd
        ? stop(counted, "budget_exhausted", now)
        : counted;
    }
    case "Pushing":
      return record.stop === null
        ? state
        : patch(state, {
            stop: {
              ...record.stop,
              graceUntil: Math.max(
                record.stop.graceUntil,
                Math.min(now + Timing.stopGraceMs, record.stop.requestedAt + Timing.stopGraceMaxMs),
              ),
            },
          });
    case "Pushed": {
      const due = record.openPullRequest && record.pullRequest === null && event.commits > 0;
      const pushed = patch(state, {
        headSha: event.headSha,
        commits: event.commits,
        pushed: true,
        work: "saved",
        rescue: null,
        rescueFailed: false,
        ...(due ? { pull: { state: "due" as const, attempts: 0, nextAt: now } } : {}),
      });
      // What git itself would not commit (e.g. a nested repository): no rescue would hold it either.
      return event.dirty ? warn(pushed, "Some changes could not be committed and are not part of the push.") : pushed;
    }
    case "Checkpoint":
      return patch(state, { headSha: event.headSha, pushed: true });
    case "NothingToPush":
      // Does not vouch for work an earlier push or rescue failed to save.
      return record.work === "none" ? patch(state, { work: "saved" }) : state;
    case "PushFailed":
      return event.final
        ? warn(
            patch(state, { work: "pending", rescue: null, rescueFailed: false }),
            `The push to \`${event.branch}\` failed: ${clamp(event.message, 500)}`,
          )
        : state;
    case "RescueUploaded":
      return event.key.startsWith(`rescue/${record.key}/`)
        ? patch(state, {
            work: record.rescueFailed ? record.work : "saved",
            // The commits matter more than the uncommitted rest.
            rescue:
              record.rescue?.kind === "git-bundle" && event.kind === "patch"
                ? record.rescue
                : { kind: event.kind, key: event.key, bytes: event.bytes, headSha: event.headSha },
            headSha: event.headSha ?? record.headSha,
            pushed: false,
          })
        : patch(state, { work: "at_risk" });
    case "RescueFailed":
      return patch(state, { work: "at_risk", rescueFailed: true });
    case "RateLimited": {
      if (event.status === "allowed" && !event.usingOverage) return state;
      const refused = event.status === "rejected" || event.usingOverage;
      const until = cooldownUntil(event.resetsAt, now);
      const told = emit(state, {
        _tag: "RateLimited",
        text: refused ? "Claude's usage limit was reached." : "Claude's usage limit is close.",
        resetsAt: event.resetsAt ?? null,
      });
      if (!refused) return told;
      // Paid overage is refused too: it is the owner's money.
      const cooling = patch(told, { cooldownDue: { until, reason: event.limitType ?? "usage limit" } });
      return record.status === "running" ? stop(cooling, "rate_limited", now) : cooling;
    }
    case "TurnCompleted": {
      const counted = usage(state, event.costUsd, event.numTurns);
      const limited = event.isError && event.code === "rate_limited" && record.cooldownDue === null;
      return patch(counted, {
        finishing: {
          text: clamp(event.text, MAX_TEXT_CHARS),
          isError: event.isError,
          code: event.code ?? null,
          structured: event.structured ?? null,
        },
        work: record.push ? record.work : "saved",
        workDueAt: now + Timing.workReportMs,
        ...(limited ? { cooldownDue: { until: cooldownUntil(undefined, now), reason: "usage limit" } } : {}),
      });
    }
    case "Failed": {
      const { work } = record;
      const message = `The sandbox failed: ${clamp(event.message, 500)}`;
      // The runner is done; only a VM whose work was explicitly not saved is kept.
      if (record.push && (work === "at_risk" || work === "pending") && record.vm !== null) {
        return patch(announceRisk(state), {
          finishing: null,
          openPrompts: [],
          turnStartedAt: null,
          work: "at_risk",
          summary: message,
        });
      }
      if (record.stop !== null) return endStop(state, record.stop.reason, now);
      return fail(state, event.code ?? "runner_failed", message, now);
    }
  }
};

/** Frames that say nothing about which turn is running. */
const PASSIVE: ReadonlySet<RunnerEvent["_tag"]> = new Set(["Hello", "Heartbeat", "Usage", "RateLimited", "Pushing"]);

/** A frame from the current runner. Repeats only refresh its liveness. */
export const frame = (state: SessionState, { event, seq, ack }: Frame, now: number): SessionState => {
  const { record } = state;
  if (!LIVE.has(record.status) || record.vm === null) return state;
  const alive = patch(state, {
    lastFrameAt: now,
    silentSince: null,
    commands: ack === undefined ? record.commands : record.commands.filter((entry) => entry.seq > ack),
  });
  if (seq !== undefined && seq <= record.runnerSeq) return alive;
  const fresh = patch(alive, seq === undefined ? {} : { runnerSeq: seq });
  // A report of the next turn: the previous one, waiting only for its pull request, is over.
  const earlier =
    record.status === "running" && record.finishing !== null && workKnown(record) && !PASSIVE.has(event._tag)
      ? finishTurn(fresh, now)
      : fresh;
  return LIVE.has(earlier.record.status) ? settle(onEvent(earlier, event, now), now) : earlier;
};

/** The runner (re)connected. */
export const connected = (state: SessionState, now: number): SessionState =>
  LIVE.has(state.record.status) ? patch(state, { lastFrameAt: now, silentSince: null }) : state;

// ── provisioning ───────────────────────────────────────────────────────────

/** Not now; `announce` is told once per distinct text. */
export const postpone = (state: SessionState, notBefore: number, announce?: SessionEventBody & { readonly text: string }): SessionState => {
  if (state.record.status !== "queued") return state;
  const { queue } = state.record;
  const told = announce === undefined || queue.announced === announce.text ? state : emit(state, announce);
  return patch(told, { queue: { notBefore, announced: announce?.text ?? queue.announced } });
};

/** Admitted: the slot is held and the VM's bearer minted. */
export const admit = (state: SessionState, tokenHash: string, now: number): SessionState =>
  state.record.status === "queued"
    ? patch(state, {
        status: "provisioning",
        provisions: state.record.provisions + 1,
        provision: { startedAt: now, attempts: 0, nextAt: now, includedPrompts: null },
        tokenHash,
        credentialsHeld: true,
        startedAt: state.record.startedAt ?? now,
        vmCostUsd: 0,
        vmTurns: 0,
        runnerSeq: 0,
        lastFrameAt: now,
        error: null,
        handoff: null,
        updatedAt: now,
      })
    : state;

/** The provider returned the VM of provision `provisions`. */
export const created = (state: SessionState, provisions: number, sandboxId: SandboxId, now: number): SessionState => {
  const { record } = state;
  if (record.status === "provisioning" && record.provisions === provisions && record.provision !== null) {
    return patch(state, {
      vm: {
        sandboxId,
        // Before the create, so the deadline never trails the provider's clock.
        deadlineAt: record.provision.startedAt + record.limits.maxSessionSeconds * 1000,
        registered: false,
        ready: false,
        runnerStarted: false,
      },
      provision: { ...record.provision, attempts: 0, nextAt: now },
    });
  }
  // The session moved on while the create was in flight: the VM only has to go.
  return record.vm?.sandboxId === sandboxId || record.deletions.some((deletion) => deletion.sandboxId === sandboxId)
    ? state
    : patch(state, {
        deletions: [...record.deletions, { sandboxId, operationId: null, accepted: false, attempts: 0, nextAt: now }],
      });
};

export const updateVm = (
  state: SessionState,
  sandboxId: SandboxId,
  changes: { readonly registered?: boolean; readonly ready?: boolean },
): SessionState =>
  state.record.vm?.sandboxId === sandboxId ? patch(state, { vm: { ...state.record.vm, ...changes } }) : state;

/** Another provisioning attempt later, or failure once the attempts are used up. */
export const provisionRetry = (
  state: SessionState,
  delayMs: number,
  exhausted: { readonly code: SessionErrorCode; readonly message: string } | null,
  now: number,
): SessionState => {
  const { record } = state;
  if (record.status !== "provisioning" || record.provision === null) return state;
  const attempts = record.provision.attempts + 1;
  return exhausted !== null && attempts >= Timing.maxCreateAttempts
    ? fail(state, exhausted.code, exhausted.message, now)
    : patch(state, { provision: { ...record.provision, attempts, nextAt: now + delayMs } });
};

/** The start request is about to be sent: from here its prompts are fixed. */
export const freezePrompts = (state: SessionState): SessionState => {
  const { provision, prompts } = state.record;
  return provision === null || provision.includedPrompts !== null
    ? state
    : patch(state, { provision: { ...provision, includedPrompts: prompts.length } });
};

/** The runner has its start request. */
export const started = (state: SessionState, now: number): SessionState => {
  const { record } = state;
  if (record.status !== "provisioning" || record.vm === null) return state;
  const included = record.provision?.includedPrompts ?? 0;
  const first = record.prompts.slice(0, included).join("\n\n") || "(the task)";
  return deliverPrompts(
    patch(state, {
      status: "running",
      vm: { ...record.vm, ready: true, runnerStarted: true },
      provision: null,
      prompts: record.prompts.slice(included),
      openPrompts: [first],
      turnStartedAt: now,
      work: "none",
      lastFrameAt: now,
      updatedAt: now,
    }),
    now,
  );
};

// ── pull request, deletion, cleanup ────────────────────────────────────────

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

const mapDeletion = (
  state: SessionState,
  sandboxId: SandboxId,
  f: (deletion: SessionRecord["deletions"][number]) => SessionRecord["deletions"][number],
): SessionState =>
  patch(state, {
    deletions: state.record.deletions.map((deletion) => (deletion.sandboxId === sandboxId ? f(deletion) : deletion)),
  });

export const deletionAccepted = (state: SessionState, { sandboxId, operationId }: SandboxDeletion, now: number): SessionState =>
  mapDeletion(state, sandboxId, (deletion) => ({ ...deletion, operationId, accepted: true, attempts: 0, nextAt: now }));

export const deletionRetry = (state: SessionState, sandboxId: SandboxId, now: number): SessionState =>
  mapDeletion(state, sandboxId, (deletion) => ({
    ...deletion,
    attempts: deletion.attempts + 1,
    nextAt: now + backoff(deletion.accepted ? Timing.verifyBackoffMs : Timing.terminateBackoffMs, deletion.attempts),
  }));

/** The provider still shows it after "completed": ask again. */
export const deletionReopened = (state: SessionState, sandboxId: SandboxId, now: number): SessionState =>
  deletionRetry(
    mapDeletion(state, sandboxId, (deletion) => ({ ...deletion, accepted: false, operationId: null })),
    sandboxId,
    now,
  );

export const deletionVerified = (state: SessionState, sandboxId: SandboxId): SessionState =>
  patch(state, { deletions: state.record.deletions.filter((deletion) => deletion.sandboxId !== sandboxId) });

export const slotHeld = (state: SessionState, held: boolean): SessionState => patch(state, { slotHeld: held });
export const credentialsRemoved = (state: SessionState): SessionState => patch(state, { credentialsHeld: false });
export const cooldownRecorded = (state: SessionState): SessionState => patch(state, { cooldownDue: null });
export const cleanupRetry = (state: SessionState, now: number): SessionState =>
  patch(state, { cleanupAt: now + Timing.storeRetryMs });
export const flushed = (state: SessionState): SessionState => patch(state, { pendingEvents: [] });
export const touched = (state: SessionState, now: number): SessionState => patch(state, { updatedAt: now });

/** The credential a session lacked may be there now. */
export const revive = (state: SessionState, now: number): SessionState => {
  const { record } = state;
  if (record.status === "queued") return patch(state, { queue: { ...record.queue, notBefore: now } });
  const lacking = record.error?.code === "needs_credentials" || record.error?.code === "claude_auth_expired";
  return record.status === "failed" && lacking ? requeue(state, now) : state;
};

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
    : warn(
        messageId === undefined
          ? state
          : patch(state, { messageIds: [...state.record.messageIds, messageId].slice(-MAX_MESSAGE_IDS) }),
        text,
      );

export const askForKey = (state: SessionState, url: string, text: string): SessionState =>
  emit(state, { _tag: "AuthRequired", url, providerName: "Anthropic", text, userId: state.record.requesterId });

// ── timers ─────────────────────────────────────────────────────────────────

export type TimerKind =
  | "provision-timeout"
  | "deadline"
  | "turn-timeout"
  | "linger"
  | "stop-timeout"
  | "lost"
  | "work-report";

interface Timer {
  readonly kind: TimerKind;
  readonly at: number;
}

const silent = (record: SessionRecord) => record.status === "running" || record.status === "stopping";

/** Armed timers, most severe first. */
export const timers = (record: SessionRecord): ReadonlyArray<Timer> => [
  ...(record.status === "stopping" && record.stop ? [{ kind: "stop-timeout" as const, at: record.stop.graceUntil }] : []),
  // A VM kept because its work is at risk is only given up at its deadline.
  ...(silent(record) && record.silentSince !== null && record.work !== "at_risk" && record.work !== "pending"
    ? [{ kind: "lost" as const, at: record.silentSince + Timing.silentConfirmMs }]
    : []),
  ...(record.status === "running" && record.vm ? [{ kind: "deadline" as const, at: record.vm.deadlineAt }] : []),
  ...(record.status === "provisioning" && record.provision
    ? [{ kind: "provision-timeout" as const, at: record.provision.startedAt + Timing.provisionTimeoutMs }]
    : []),
  ...(record.finishing !== null && record.work !== "saved" && record.work !== "at_risk" && record.workDueAt !== null
    ? [{ kind: "work-report" as const, at: record.workDueAt }]
    : []),
  ...(record.status === "running" && record.finishing === null && record.turnStartedAt !== null
    ? [{ kind: "turn-timeout" as const, at: record.turnStartedAt + record.limits.maxTurnSeconds * 1000 }]
    : []),
  ...(record.status === "running" && record.lingerUntil !== null
    ? [{ kind: "linger" as const, at: record.lingerUntil }]
    : []),
];

const fire = (state: SessionState, kind: TimerKind, now: number): SessionState => {
  const { record } = state;
  switch (kind) {
    case "provision-timeout":
      return fail(state, "provision_timeout", "The sandbox did not start in time. Send a message to retry.", now);
    case "deadline":
      return stop(state, "session_timeout", now);
    case "turn-timeout":
      return stop(state, "turn_timeout", now);
    case "linger":
      return complete(patch(state, { lingerUntil: null }), now);
    case "lost":
      return fail(
        state,
        "vm_lost",
        `Lost contact with the sandbox. ${whereWorkIs(record)} Send a message to continue.`,
        now,
      );
    case "work-report":
      return settle(patch(announceRisk(state), { work: "at_risk" }), now);
    case "stop-timeout": {
      const stopping = record.stop;
      if (stopping === null || record.vm === null) return state;
      const risk = record.push && (record.work === "at_risk" || record.work === "pending");
      // The one exception to deleting at the end of the grace: work known to be nowhere else.
      return risk && record.vm.deadlineAt > now
        ? patch(announceRisk(state), { stop: { ...stopping, graceUntil: record.vm.deadlineAt } })
        : endStop(state, stopping.reason, now);
    }
  }
};

/** Fire every due timer. */
export const advance = (state: SessionState, now: number): SessionState => {
  const due = timers(state.record).find((timer) => timer.at <= now);
  if (due === undefined) return state;
  const next = fire(state, due.kind, now);
  return next === state ? state : advance(next, now);
};

/** The provider has no such VM any more. */
export const vmGone = (state: SessionState, sandboxId: SandboxId, reason: string | null, now: number): SessionState =>
  state.record.vm?.sandboxId === sandboxId && LIVE.has(state.record.status)
    ? fail(
        state,
        state.record.status === "provisioning" ? "provision_failed" : "vm_lost",
        `The sandbox ended${reason ? ` (${clamp(reason, 300)})` : ""}. ${whereWorkIs(state.record)} Send a message to continue.`,
        now,
      )
    : state;

/** Silent, but the provider still has the VM: start the clock on calling it lost. */
export const stillSilent = (state: SessionState, now: number): SessionState =>
  silent(state.record) && state.record.silentSince === null ? patch(state, { silentSince: now }) : state;

// ── owed effects ───────────────────────────────────────────────────────────

export type Work =
  | { readonly kind: "cooldown"; readonly at: number }
  | { readonly kind: "terminate"; readonly at: number; readonly sandboxId: SandboxId }
  | { readonly kind: "verify"; readonly at: number; readonly deletion: SandboxDeletion }
  | { readonly kind: "admit" | "create" | "register" | "await" | "start"; readonly at: number }
  | { readonly kind: "probe"; readonly at: number; readonly sandboxId: SandboxId }
  | { readonly kind: "release-slot" | "remove-credentials" | "forget"; readonly at: number };

/** Every provider/store effect the record still owes, in the order to do them. */
export const owedWork = (record: SessionRecord): ReadonlyArray<Work> => {
  const terminating = record.deletions.filter((deletion) => !deletion.accepted);
  const work: Array<Work> = [];
  if (record.cooldownDue !== null) work.push({ kind: "cooldown", at: record.cleanupAt });
  for (const deletion of terminating) {
    work.push({ kind: "terminate", at: deletion.nextAt, sandboxId: deletion.sandboxId });
  }
  if (record.status === "provisioning" && record.provision !== null) {
    const at = record.provision.nextAt;
    if (record.vm === null) work.push({ kind: "create", at });
    else if (!record.vm.registered) work.push({ kind: "register", at });
    else if (!record.vm.ready) work.push({ kind: "await", at });
    else work.push({ kind: "start", at });
  }
  // One VM at a time: the previous one's deletion must have been accepted.
  if (record.status === "queued" && terminating.length === 0) {
    work.push({ kind: "admit", at: record.queue.notBefore });
  }
  if (silent(record) && record.vm !== null && record.silentSince === null) {
    work.push({ kind: "probe", at: record.lastFrameAt + Timing.silentMs, sandboxId: record.vm.sandboxId });
  }
  if (TERMINAL.has(record.status)) {
    if (record.slotHeld && terminating.length === 0) work.push({ kind: "release-slot", at: record.cleanupAt });
    if (record.credentialsHeld) work.push({ kind: "remove-credentials", at: record.cleanupAt });
    if (!record.slotHeld && !record.credentialsHeld && record.deletions.length === 0) {
      work.push({ kind: "forget", at: (record.endedAt ?? record.updatedAt) + Timing.retentionMs });
    }
  }
  for (const deletion of record.deletions.filter((entry) => entry.accepted)) {
    work.push({
      kind: "verify",
      at: deletion.nextAt,
      deletion: { sandboxId: deletion.sandboxId, operationId: deletion.operationId },
    });
  }
  return work;
};

export const pullDueAt = (record: SessionRecord): number | null =>
  record.pull.state === "due" && record.pullRequest === null ? record.pull.nextAt : null;

/** When the engine has to look at the session again; `null`: never. */
export const nextDueAt = (record: SessionRecord): number | null => {
  const all = [
    ...timers(record).map((timer) => timer.at),
    ...owedWork(record).map((work) => work.at),
    ...[pullDueAt(record)].filter((at) => at !== null),
  ];
  return all.length === 0 ? null : Math.min(...all);
};
