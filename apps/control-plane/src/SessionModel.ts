/**
 * The session engine's persisted record and every pure decision the SessionDO
 * makes about it: status transitions, timers (alarm computation), branch
 * naming, prompts and the `StartRequest` sent to the runner.
 */
import { Limits } from "@lca/core";
import type { Requester, RoutingHints, StartRequest, Task } from "@lca/core";
import type { EnvironmentLimits } from "@lca/runner/Environment";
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
}

/** Deployment-wide caps (`SESSION_IDLE_SECONDS` / `SESSION_MAX_SECONDS`). */
export interface LimitCaps {
  readonly idleSeconds?: number | undefined;
  readonly maxSessionSeconds?: number | undefined;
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
});

export interface VmCoords {
  readonly microvmId: string;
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
  readonly error: string | null;
}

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

export type TimerKind = "queued-kick" | "provision-timeout" | "idle" | "deadline" | "stop-timeout";

export interface Timer {
  readonly kind: TimerKind;
  readonly at: number;
}

export const STOP_GRACE_MS = 60 * 1000;
/** Re-kick a session stuck in `queued` (e.g. its background start was lost). */
export const QUEUED_KICK_MS = 2 * 60 * 1000;

/** Every timer currently armed for `record`. */
export const timers = (record: SessionRecord): ReadonlyArray<Timer> => {
  const out: Timer[] = [];
  if (record.vm) out.push({ kind: "deadline", at: record.vm.deadlineAt });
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
  "queued-kick": 4,
};

/** The timer that is due at `now` (most severe first), if any. */
export const dueTimer = (record: SessionRecord, now: number): TimerKind | null => {
  const due = timers(record)
    .filter((t) => t.at <= now)
    .sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind]);
  return due[0]?.kind ?? null;
};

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
  readonly workdir: string;
  readonly setupCommands: ReadonlyArray<string>;
  readonly model: string;
  readonly git: { readonly authorName: string; readonly authorEmail: string; readonly coAuthors: ReadonlyArray<string> };
  readonly prompt: string;
}): StartRequest => {
  const { record } = options;
  const urls = vmUrls(options.vmOrigin, record.key, record.repo);
  return {
    sessionKey: record.key,
    controlUrl: urls.controlUrl,
    sessionToken: options.sessionToken,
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
      prompt: options.prompt,
      systemPromptAppend: systemPromptAppend(record),
      model: options.model,
      llmBaseUrl: urls.llmBaseUrl,
      maxBudgetUsd: Math.max(0, record.limits.maxBudgetUsd - record.costUsd),
      maxTurns: record.limits.maxTurns,
    },
    setupCommands: [...options.setupCommands],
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
