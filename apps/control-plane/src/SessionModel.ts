/**
 * The session engine's persisted record and every pure decision the SessionDO
 * makes about it: status transitions, timers (alarm computation), branch
 * naming, prompts and the `StartRequest` sent to the runner.
 */
import { Limits, McpServerName } from "@sortie/core";
import type { AgentBundle, ControlCommand, Requester, RoutingHints, StartRequest, Task } from "@sortie/core";
import type { EnvironmentLimits } from "@sortie/runner/Environment";
import * as Redacted from "effect/Redacted";
import type { GitHubIdentity } from "./Rpc.ts";

export type SessionStatus =
  | "queued"
  | "awaiting_credentials"
  | "provisioning"
  | "running"
  | "idle"
  | "stopping"
  | "completed"
  | "failed"
  | "terminated";

/** Statuses after which the session holds no VM and no slot. */
export const RESTING: ReadonlySet<SessionStatus> = new Set(["idle", "completed", "failed", "terminated"]);
/**
 * Statuses in which the session's bearer is honoured by the proxies.
 * `stopping` is included so the runner can still push the interrupted turn's
 * work (and report it) during the stop grace period.
 */
export const LIVE: ReadonlySet<SessionStatus> = new Set(["provisioning", "running", "stopping"]);

export interface EffectiveLimits {
  readonly maxSessionSeconds: number;
  readonly idleSeconds: number;
  readonly provisionTimeoutSeconds: number;
  readonly maxBudgetUsd: number;
  readonly maxTurns: number;
  /**
   * Inbound keepalive period cap in seconds (`SESSION_KEEPALIVE_SECONDS`);
   * absent = the default period. See `keepaliveIntervalMs`.
   */
  readonly keepaliveSeconds?: number;
}

/** Deployment-wide caps (`SESSION_IDLE_SECONDS` / `SESSION_MAX_SECONDS` / `SESSION_KEEPALIVE_SECONDS`). */
export interface LimitCaps {
  readonly idleSeconds?: number | undefined;
  readonly maxSessionSeconds?: number | undefined;
  readonly keepaliveSeconds?: number | undefined;
}

const capped = (value: number, cap: number | undefined) => (cap !== undefined && cap > 0 ? Math.min(value, cap) : value);

export const effectiveLimits = (env: EnvironmentLimits = {}, caps: LimitCaps = {}): EffectiveLimits => ({
  maxSessionSeconds: capped(
    Math.min(env.maxSessionSeconds ?? Limits.maxSessionSeconds, Limits.maxSessionSeconds),
    caps.maxSessionSeconds,
  ),
  idleSeconds: capped(env.idleSeconds ?? Limits.idleSeconds, caps.idleSeconds),
  provisionTimeoutSeconds: Limits.provisionTimeoutSeconds,
  maxBudgetUsd: env.maxBudgetUsd ?? Limits.maxBudgetUsd,
  maxTurns: env.maxTurns ?? Limits.maxTurns,
  ...(caps.keepaliveSeconds !== undefined && caps.keepaliveSeconds > 0 ? { keepaliveSeconds: caps.keepaliveSeconds } : {}),
});

export interface VmCoords {
  readonly sandboxId: string;
  readonly endpoint: string;
  readonly startedAt: number;
  /** Hard deadline (VM start + maxSessionSeconds). */
  readonly deadlineAt: number;
}

export interface SessionRecord {
  readonly key: string;
  readonly source: string;
  readonly tenantId: string;
  readonly externalSessionId: string;
  readonly status: SessionStatus;
  readonly requester: Requester;
  readonly task: Task;
  readonly hints: RoutingHints;
  readonly meta: Readonly<Record<string, string>>;
  /** Public origin of the Worker that received the first webhook. */
  readonly origin: string;
  readonly envId: string;
  readonly repo: { readonly owner: string; readonly name: string; readonly baseBranch: string };
  readonly branch: string;
  readonly limits: EffectiveLimits;
  readonly vm: VmCoords | null;
  /** sha256 hex of the current VM's session bearer. */
  readonly tokenHash: string | null;
  /** Prompts waiting for a connected runner (or folded into the next start). */
  readonly queuedPrompts: ReadonlyArray<string>;
  readonly prUrl: string | null;
  readonly prNumber: number | null;
  /** Prompts delivered to the runner whose turn has not completed yet. */
  readonly pendingTurns: number;
  /** Total spend across every VM of this session. */
  readonly costUsd: number;
  /** The current VM's last reported (cumulative) spend. */
  readonly vmCostUsd: number;
  /** How many VMs this session has started (0 = never provisioned). */
  readonly provisions: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly provisionStartedAt: number | null;
  /** Any runner traffic, heartbeats included. */
  readonly lastActivityAt: number;
  /** Last prompt delivered / turn completed: the base of the idle timer. */
  readonly lastInteractionAt: number;
  readonly stopRequestedAt: number | null;
  /** Why the session is `stopping`: a user stop or the hard deadline. */
  readonly stopReason: StopReason | null;
  /**
   * Last inbound keepalive attempt to the current VM (`null` = none yet; the
   * first one is due a keepalive interval after the VM started). Keepalives
   * never count as session activity.
   */
  readonly lastKeepaliveAt: number | null;
  /** Consecutive failed keepalives to the current VM. */
  readonly keepaliveFailures: number;
  /** When the current run of failed keepalives began (absent/null: none failing). */
  readonly keepaliveFailingSince?: number | null;
  /** Highest runner event `seq` processed for the current VM (dedupes resends). */
  readonly runnerSeq?: number;
  /** Last command `seq` assigned (monotonic across VMs). */
  readonly commandSeq?: number;
  /** Commands written to the runner and not yet acknowledged; resent on reconnect. */
  readonly outbox?: ReadonlyArray<OutboxEntry>;
  readonly error: string | null;
}

export interface OutboxEntry {
  readonly seq: number;
  readonly command: ControlCommand;
}

/** Unacknowledged commands kept per session (a runner that never acks cannot grow it forever). */
export const MAX_OUTBOX = 100;

export type StopReason = "user" | "deadline";

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

const slug = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/\.{2,}/g, ".") // `..` is not allowed in git ref names
    .replace(/^[-.]+|[-.]+$/g, "")
    .replace(/\.lock$/, "");

/** `agent/<identifier lowercased>` or `agent/<short session id>`. */
export const branchName = (task: Task, externalSessionId: string): string => {
  const fromIdentifier = task.identifier ? slug(task.identifier) : "";
  if (fromIdentifier) return `agent/${fromIdentifier}`;
  const short = slug(externalSessionId).replace(/[^a-z0-9]/g, "").slice(0, 8);
  return `agent/${short || "session"}`;
};

export const formatCoAuthor = (name: string, email: string): string => `${name} <${email}>`;

// ---------------------------------------------------------------------------
// Timers → the single storage alarm
// ---------------------------------------------------------------------------

export type TimerKind = "queued-kick" | "provision-timeout" | "idle" | "deadline" | "stop-timeout" | "keepalive";

export interface Timer {
  readonly kind: TimerKind;
  readonly at: number;
}

/**
 * How long a `stopping` session waits for the runner's final (pushed) turn
 * before the VM is terminated anyway. Used for user stops and the deadline.
 */
export const STOP_GRACE_MS = 60 * 1000;
/** Re-kick a session stuck in `queued` (e.g. its background start was lost). */
export const QUEUED_KICK_MS = 2 * 60 * 1000;

/**
 * The window the keepalive period stays well inside (≤ window/3). Boat never
 * suspends a sandbox for idleness (only its auto-stop, the hard cap, stops
 * it), so the keepalive is purely a liveness probe of the runner: several
 * probes always fit in the time a lost sandbox may go unnoticed.
 */
export const KEEPALIVE_WINDOW_SECONDS = 30 * 60;

/** Nominal keepalive (runner `/health` probe) period while a sandbox is live. */
export const KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000;
/** After a failed keepalive, retry sooner. */
export const KEEPALIVE_RETRY_MS = 60 * 1000;
/** This many consecutive failed keepalives mean the VM is lost. */
export const KEEPALIVE_MAX_FAILURES = 3;
/** How long a cached data-plane port token is reused before it is fetched again. */
export const AUTH_TOKEN_MINUTES = 60;
/** Refetch the port token when the cached one is due within this. */
export const AUTH_REFRESH_MARGIN_MS = 10 * 60 * 1000;
/**
 * The sandbox's Boat `autoStop` is the DO deadline plus this, so the DO's
 * graceful stop (≤ STOP_GRACE_MS) always runs first and Boat is only the
 * backstop.
 */
export const HARD_CAP_GRACE_SECONDS = 120;

/**
 * Keepalive period: 5 minutes (or the shorter `capSeconds`), and always
 * strictly below window/3. A cap can only shorten it.
 */
export const keepaliveIntervalMs = (
  maxIdleDurationSeconds: number = KEEPALIVE_WINDOW_SECONDS,
  capSeconds?: number,
): number => {
  const nominal = capSeconds !== undefined && capSeconds > 0 ? Math.min(KEEPALIVE_INTERVAL_MS, capSeconds * 1000) : KEEPALIVE_INTERVAL_MS;
  return Math.max(1000, Math.min(nominal, Math.floor((maxIdleDurationSeconds * 1000) / 3) - 1000));
};

/** The Boat-side hard cap (`autoStop`) for a sandbox of a session with these limits. */
export const sandboxAutoStopSeconds = (limits: Pick<EffectiveLimits, "maxSessionSeconds">): number =>
  limits.maxSessionSeconds + HARD_CAP_GRACE_SECONDS;

/** Every timer currently armed for `record`. */
export const timers = (record: SessionRecord): ReadonlyArray<Timer> => {
  const out: Timer[] = [];
  // While stopping, the stop-timeout (≤ STOP_GRACE_MS) already bounds the VM.
  if (record.vm && record.status !== "stopping") out.push({ kind: "deadline", at: record.vm.deadlineAt });
  // Not while stopping: the stop grace (≤ STOP_GRACE_MS) is far below the
  // keepalive window, and the runner may already have exited — a failed ping there
  // must not turn a deadline/user stop into "lost contact".
  if (record.vm && LIVE.has(record.status) && record.status !== "stopping") {
    const failures = record.keepaliveFailures ?? 0;
    const interval = keepaliveIntervalMs(KEEPALIVE_WINDOW_SECONDS, record.limits.keepaliveSeconds);
    const period = failures > 0 ? Math.min(KEEPALIVE_RETRY_MS, interval) : interval;
    out.push({ kind: "keepalive", at: (record.lastKeepaliveAt ?? record.vm.startedAt) + period });
  }
  switch (record.status) {
    case "queued":
      out.push({ kind: "queued-kick", at: record.updatedAt + QUEUED_KICK_MS });
      break;
    case "provisioning":
      if (record.provisionStartedAt !== null) {
        out.push({
          kind: "provision-timeout",
          at: record.provisionStartedAt + record.limits.provisionTimeoutSeconds * 1000,
        });
      }
      break;
    case "running": {
      // Mid-turn, only runner silence counts (heartbeats keep it alive);
      // between turns, the clock runs from the last prompt / answer.
      const base = record.pendingTurns > 0 ? record.lastActivityAt : record.lastInteractionAt;
      out.push({ kind: "idle", at: base + record.limits.idleSeconds * 1000 });
      break;
    }
    case "stopping":
      out.push({ kind: "stop-timeout", at: (record.stopRequestedAt ?? record.updatedAt) + STOP_GRACE_MS });
      break;
    default:
      break;
  }
  return out;
};

/** When the storage alarm should fire next, or `null` for no alarm. */
export const nextAlarmAt = (record: SessionRecord): number | null => {
  const all = timers(record);
  return all.length === 0 ? null : Math.min(...all.map((t) => t.at));
};

const PRIORITY: Record<TimerKind, number> = {
  deadline: 0,
  "stop-timeout": 1,
  "provision-timeout": 2,
  idle: 3,
  keepalive: 4,
  "queued-kick": 5,
};

/** The timer that is due at `now` (most severe first), if any. */
export const dueTimer = (record: SessionRecord, now: number): TimerKind | null => {
  const due = timers(record)
    .filter((t) => t.at <= now)
    .sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind]);
  return due[0]?.kind ?? null;
};

// ---------------------------------------------------------------------------
// VM liveness: keepalives and data-plane auth
// ---------------------------------------------------------------------------

export interface CachedAuth {
  readonly sandboxId: string;
  /** When the token expires (mint time + AUTH_TOKEN_MINUTES). */
  readonly expiresAt: number;
}

export const authExpiresAt = (mintedAt: number): number => mintedAt + AUTH_TOKEN_MINUTES * 60 * 1000;

/** Mint a fresh data-plane token unless the cached one is for this VM and not near expiry. */
export const authNeedsRefresh = (cached: CachedAuth | null, sandboxId: string, now: number): boolean =>
  cached === null || cached.sandboxId !== sandboxId || now >= cached.expiresAt - AUTH_REFRESH_MARGIN_MS;

/**
 * Fold a keepalive result into the record. Deliberately leaves
 * `lastActivityAt` / `lastInteractionAt` alone: a keepalive is not activity.
 */
export const recordKeepalive = (
  record: Pick<SessionRecord, "keepaliveFailures" | "keepaliveFailingSince">,
  ok: boolean,
  now: number,
): { readonly lastKeepaliveAt: number; readonly keepaliveFailures: number; readonly keepaliveFailingSince: number | null } => ({
  lastKeepaliveAt: now,
  keepaliveFailures: ok ? 0 : (record.keepaliveFailures ?? 0) + 1,
  keepaliveFailingSince: ok ? null : (record.keepaliveFailingSince ?? now),
});

/**
 * A VM whose control plane still says RUNNING but that cannot be reached is
 * only declared lost after an outage of `vmLostAfterMs`: a short network
 * partition must not kill a long agent session (the runner redials and
 * resends). Capped at 2 minutes.
 */
export const VM_LOST_MIN_OUTAGE_MS = 2 * 60 * 1000;

/**
 * The outage after which an unreachable VM is lost: 2 minutes, or 3/4 of the
 * idle window if shorter (so a lost VM is reported before idle would quietly
 * reap it). Always longer than a live runner needs to be heard from again:
 * it heartbeats every ≤ idle/6 and redials within 2.5 heartbeats + ≤ 15s of
 * backoff (≈ 0.42 × idle + 15s, below 0.75 × idle for idle ≥ 60s).
 */
export const vmLostAfterMs = (limits: Pick<EffectiveLimits, "idleSeconds">): number =>
  Math.min(VM_LOST_MIN_OUTAGE_MS, Math.floor(limits.idleSeconds * 750));

/**
 * The VM is lost when keepalives have failed KEEPALIVE_MAX_FAILURES times in
 * a row, for at least `vmLostAfterMs`, and the runner has not been heard from
 * (control-channel frame or reconnect) since the failures began.
 * (A TERMINATED/FAILED VM is handled at once, see `vmStateVerdict`.)
 */
export const vmLost = (
  record: Pick<SessionRecord, "keepaliveFailures" | "keepaliveFailingSince" | "lastActivityAt" | "limits">,
  now: number,
): boolean => {
  if ((record.keepaliveFailures ?? 0) < KEEPALIVE_MAX_FAILURES) return false;
  const since = record.keepaliveFailingSince;
  if (since === null || since === undefined) return false;
  if (record.lastActivityAt > since) return false;
  return now - since >= vmLostAfterMs(record.limits);
};

/** Runner heartbeat period: 20s, but always ≤ idle/6 (≥ 5s) so a dead connection is noticed well within the idle window. */
export const runnerHeartbeatSeconds = (limits: Pick<EffectiveLimits, "idleSeconds">): number =>
  Math.max(5, Math.min(20, Math.floor(limits.idleSeconds / 6)));

/** Is this runner event `seq` new for the current VM? (No seq: unsequenced, always processed.) */
export const isNewRunnerSeq = (record: Pick<SessionRecord, "runnerSeq">, seq: number | undefined): boolean =>
  seq === undefined || seq > (record.runnerSeq ?? 0);

/** Drop every outbox entry the runner acknowledged. */
export const pruneOutbox = (outbox: ReadonlyArray<OutboxEntry> | undefined, ack: number): ReadonlyArray<OutboxEntry> =>
  (outbox ?? []).filter((entry) => entry.seq > ack);

/** Assign the next command seq and queue the command until acknowledged. */
export const enqueueCommand = (
  record: Pick<SessionRecord, "commandSeq" | "outbox">,
  command: ControlCommand,
): { readonly commandSeq: number; readonly outbox: ReadonlyArray<OutboxEntry> } => {
  const seq = (record.commandSeq ?? 0) + 1;
  return { commandSeq: seq, outbox: [...(record.outbox ?? []), { seq, command }].slice(-MAX_OUTBOX) };
};

/** `4h`, `1h 30m`, `1m 30s`, `45s`. */
export const formatDuration = (seconds: number): string => {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
};

export const deadlineMessage = (record: Pick<SessionRecord, "limits" | "branch" | "prUrl">): string =>
  `Time limit (${formatDuration(record.limits.maxSessionSeconds)}) reached — work so far is pushed to \`${record.branch}\`${
    record.prUrl ? ` (${record.prUrl})` : ""
  }. Send a message to continue in a fresh sandbox.`;

export const vmLostMessage = (record: Pick<SessionRecord, "branch" | "limits">): string =>
  `Lost contact with the sandbox (health checks failing for over ${formatDuration(vmLostAfterMs(record.limits) / 1000)}), so it was shut down. Any pushed work is on \`${record.branch}\`; send a message to retry.`;

/**
 * What a failed keepalive should do given the VM's control-plane state
 * (Boat `getSandbox`, normalized): a SUSPENDED (stopped) sandbox is resumed
 * — Boat never wakes a stopped sandbox on its own; a TERMINATED (deleted) /
 * FAILED sandbox is gone for good, so waiting for more failed
 * keepalives is pointless; anything else counts as a plain failure.
 */
export type VmStateVerdict = "resume" | "gone" | "count";
export const vmStateVerdict = (state: string): VmStateVerdict => {
  const s = state.toUpperCase();
  if (s === "SUSPENDED" || s === "SUSPENDING") return "resume";
  if (s === "TERMINATED" || s === "TERMINATING" || s === "FAILED" || s === "STOPPED") return "gone";
  return "count";
};

export const vmGoneMessage = (record: Pick<SessionRecord, "branch">, state: string, reason?: string): string =>
  `The sandbox was shut down by the platform (${state}${reason ? `: ${reason}` : ""}). Any pushed work is on \`${record.branch}\`; send a message to continue in a fresh sandbox.`;

// ---------------------------------------------------------------------------
// Cost accounting
// ---------------------------------------------------------------------------

/**
 * Fold a runner-reported spend into the record. The runner reports the
 * Claude Agent SDK's `total_cost_usd`, which is cumulative for the VM's one
 * streaming `query()`; a value lower than the last one (a fresh query) is
 * treated as a new running total.
 */
export const accrueCost = (
  record: Pick<SessionRecord, "costUsd" | "vmCostUsd">,
  reportedUsd: number,
): { readonly costUsd: number; readonly vmCostUsd: number } => {
  const reported = Number.isFinite(reportedUsd) ? Math.max(0, reportedUsd) : 0;
  const delta = reported >= record.vmCostUsd ? reported - record.vmCostUsd : reported;
  return { costUsd: record.costUsd + delta, vmCostUsd: reported };
};

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

export const initialPrompt = (record: Pick<SessionRecord, "task" | "branch" | "provisions">, followUps: ReadonlyArray<string>): string => {
  const parts: string[] = [];
  if (record.provisions > 0) {
    parts.push(
      `You are resuming earlier work on this task. Your previous commits are on branch \`${record.branch}\`, which is already checked out.`,
    );
  }
  parts.push(`# ${record.task.title}`);
  if (record.task.url) parts.push(`Task: ${record.task.url}`);
  parts.push(record.task.body);
  if (followUps.length > 0) {
    parts.push("## Follow-up instructions", ...followUps.map((p) => `- ${p}`));
  }
  return parts.join("\n\n");
};

export const systemPromptAppend = (record: Pick<SessionRecord, "branch" | "repo">): string =>
  [
    `You are an autonomous coding agent working in a checkout of ${record.repo.owner}/${record.repo.name}.`,
    `Work only on branch \`${record.branch}\` (based on \`${record.repo.baseBranch}\`).`,
    "Make focused commits with clear messages. The harness pushes your branch and opens a pull request after each turn;",
    "do not push other branches, rewrite history of the base branch, or try to open pull requests yourself.",
    "End each turn with a concise summary of what you changed and anything the requester must decide.",
  ].join(" ");

// ---------------------------------------------------------------------------
// VM wiring
// ---------------------------------------------------------------------------

export const toWebSocketOrigin = (origin: string): string =>
  origin.replace(/\/+$/, "").replace(/^http(s?):/i, (_, s: string) => `ws${s}:`);

export const vmUrls = (vmOrigin: string, key: string, repo: { readonly owner: string; readonly name: string }) => {
  const base = vmOrigin.replace(/\/+$/, "");
  return {
    controlUrl: `${toWebSocketOrigin(base)}/vm/${key}/ws`,
    cloneUrl: `${base}/git/${key}/${repo.owner}/${repo.name}.git`,
    llmBaseUrl: `${base}/llm/${key}`,
    rescueUrl: `${base}/rescue/${key}`,
    mcpBaseUrl: `${base}/mcp/${key}`,
  };
};

export interface GitAuthor {
  readonly name: string;
  readonly email: string;
}

/**
 * Commits are authored by the linked GitHub user; otherwise by the app bot
 * with the requester as `Co-authored-by` (their GitHub noreply if known,
 * else the source app's email, else nobody).
 */
export const gitIdentity = (options: {
  readonly linked: GitHubIdentity | null;
  readonly bot: GitAuthor;
  readonly requester: Requester;
}): { readonly authorName: string; readonly authorEmail: string; readonly coAuthors: ReadonlyArray<string> } => {
  if (options.linked) {
    return {
      authorName: options.linked.name ?? options.linked.login,
      authorEmail: options.linked.noreplyEmail,
      coAuthors: [],
    };
  }
  const name = options.requester.name ?? options.requester.id;
  return {
    authorName: options.bot.name,
    authorEmail: options.bot.email,
    coAuthors: options.requester.email ? [formatCoAuthor(name, options.requester.email)] : [],
  };
};

export const buildStartRequest = (options: {
  readonly record: SessionRecord;
  readonly vmOrigin: string;
  readonly sessionToken: string;
  readonly bundle: AgentBundle;
  readonly workdir: string;
  readonly setupCommands: ReadonlyArray<string>;
  readonly model: string;
  readonly git: { readonly authorName: string; readonly authorEmail: string; readonly coAuthors: ReadonlyArray<string> };
  readonly prompt: string;
}): StartRequest => {
  const { record } = options;
  const urls = vmUrls(options.vmOrigin, record.key, record.repo);
  const { bundle } = options;
  const sessionToken = Redacted.make(options.sessionToken);
  return {
    sessionKey: record.key,
    controlUrl: urls.controlUrl,
    sessionToken,
    repo: {
      cloneUrl: urls.cloneUrl,
      baseBranch: record.repo.baseBranch,
      branch: record.branch,
      workdir: options.workdir,
    },
    git: {
      authorName: options.git.authorName,
      authorEmail: options.git.authorEmail,
      coAuthors: [...options.git.coAuthors],
    },
    agent: {
      bundle,
      auth: { _tag: "api_key", baseUrl: urls.llmBaseUrl, key: sessionToken },
      prompt: options.prompt,
      systemPromptAppend: systemPromptAppend(record),
      model: options.model,
      maxBudgetUsd: Math.max(0, record.limits.maxBudgetUsd - record.costUsd),
      maxTurns: record.limits.maxTurns,
    },
    mcp: Object.keys(bundle.spec.mcp).map((server) => ({
      server: McpServerName.make(server),
      url: `${urls.mcpBaseUrl}/${server}`,
    })),
    previousTurns: [],
    rescueUrl: urls.rescueUrl,
    checkpointSeconds: bundle.spec.limits.checkpointSeconds ?? Limits.checkpointSeconds,
    setupCommands: [...options.setupCommands],
    control: { heartbeatSeconds: runnerHeartbeatSeconds(record.limits) },
  };
};

export const pullRequestTitle = (task: Task): string =>
  task.identifier ? `${task.identifier}: ${task.title}` : task.title;

export const pullRequestBody = (record: Pick<SessionRecord, "task" | "requester">): string =>
  [
    record.task.url ? `Task: ${record.task.url}` : undefined,
    `Requested by ${record.requester.name ?? record.requester.id}.`,
    "",
    "Opened by the coding agent. Review the changes before merging.",
  ]
    .filter((line) => line !== undefined)
    .join("\n");

/** Append a PR mention to a turn's answer. */
export const withPullRequest = (text: string, prUrl: string | null): string =>
  prUrl && !text.includes(prUrl) ? `${text}\n\nPull request: ${prUrl}` : text;
