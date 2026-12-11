/** What a session persists. Only `Machine.ts` changes it. */
import {
  CheckoutObservation,
  AgentAuthMode,
  AgentName,
  AgentSpec,
  ControlCommand,
  HandoffResult,
  ModelObservation,
  PullRequestRef,
  RepoRef,
  Requester,
  RescueRef,
  SandboxId,
  SessionErrorCode,
  SessionErrorInfo,
  SessionEventBody,
  SessionKey,
  Task,
  TurnDigest,
} from "@sortie/core";
import { DurableStore } from "@sortie/core";
import * as Schema from "effect/Schema";
import { EffectiveLimits } from "./Limits.ts";

export const SessionStatus = Schema.Literals([
  /** Waiting for a slot, a credential's cooldown or the previous VM's deletion. */
  "queued",
  "provisioning",
  "running",
  /** The runner was told to push and end. */
  "stopping",
  "completed",
  "failed",
  "stopped",
]);
export type SessionStatus = typeof SessionStatus.Type;

export const TERMINAL: ReadonlySet<SessionStatus> = new Set(["completed", "failed", "stopped"]);
/** Statuses with a VM whose bearer the proxies honour (`stopping` still pushes). */
export const LIVE: ReadonlySet<SessionStatus> = new Set(["provisioning", "running", "stopping"]);

export const StopReason = Schema.Literals(["user", "session_timeout", "turn_timeout", "budget_exhausted", "rate_limited"]);
export type StopReason = typeof StopReason.Type;

/**
 * Where the work of the VM is:
 * `none` nothing reported since the turn started; `saved` pushed, rescued or
 * nothing to push; `pending` the push failed, a rescue is awaited; `at_risk`
 * neither worked. Only `saved` allows deleting the VM before a deadline.
 */
export const WorkState = Schema.Literals(["none", "saved", "pending", "at_risk"]);
export type WorkState = typeof WorkState.Type;

const At = Schema.Int;

export const Vm = Schema.Struct({
  sandboxId: SandboxId,
  deadlineAt: At,
  /** In the ledger. */
  registered: Schema.Boolean,
  ready: Schema.Boolean,
  runnerStarted: Schema.Boolean,
});
export type Vm = typeof Vm.Type;

const Provision = Schema.Struct({
  startedAt: At,
  attempts: Schema.Int,
  nextAt: At,
  /** Queued prompts folded into the start request; `null` until it is first sent. */
  includedPrompts: Schema.NullOr(Schema.Int),
});

export const Deletion = Schema.Struct({
  sandboxId: SandboxId,
  operationId: Schema.NullOr(Schema.String),
  /** The provider took the request. */
  accepted: Schema.Boolean,
  attempts: Schema.Int,
  nextAt: At,
});
export type Deletion = typeof Deletion.Type;

const Finishing = Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
  code: Schema.NullOr(SessionErrorCode),
  structured: Schema.NullOr(Schema.Json),
  models: Schema.optionalKey(ModelObservation),
});

/** What the runner is doing right now, as a fixed label (tool name and first command word, never arguments). */
export const Activity = Schema.Struct({ label: Schema.String, startedAt: Schema.Int });
export type Activity = typeof Activity.Type;

export const SessionRecord = Schema.Struct({
  key: SessionKey,
  source: Schema.String,
  tenantId: Schema.String,
  externalSessionId: Schema.String,
  requesterId: Schema.String,
  origin: Schema.String,
  meta: Schema.Record(Schema.String, Schema.String),
  metadata: Schema.Record(Schema.String, Schema.String),
  /** Sessions between a person and this one. */
  depth: Schema.Int,

  agent: AgentName,
  environment: Schema.String,
  auth: AgentAuthMode,
  push: Schema.Boolean,
  openPullRequest: Schema.Boolean,
  handoffs: Schema.Array(AgentName),
  /** The MCP servers (and tools) of the agent as it was started. */
  mcp: AgentSpec.fields.mcp,
  repo: RepoRef,
  branch: Schema.String,
  /** Compare-and-swap base for the branch's first checkout (requested work target); absent: none. */
  expectedHead: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Read-only pin: the commit the checkout must be at (requested by the caller); absent: none. */
  inspectHead: Schema.optionalKey(Schema.String),
  /**
   * The control plane's write lease of `branch` (pushing sessions): its generation, and whether it was given back.
   * Absent on records from before leases existed: such a session cannot push.
   */
  lease: Schema.optionalKey(Schema.NullOr(Schema.Struct({ generation: Schema.Int, released: Schema.Boolean }))),
  /** Since when admission waits for another session to give the branch's lease back. */
  leaseWaitSince: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  /** The provider's hourly VM start allowance is used up: the session waits, and starts on its own at this time. */
  startLimitUntil: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  limits: EffectiveLimits,

  status: SessionStatus,
  queue: Schema.Struct({ notBefore: At, announced: Schema.NullOr(Schema.String) }),
  /** How many VMs were started; also the create idempotency counter. */
  provisions: Schema.Int,
  provision: Schema.NullOr(Provision),
  vm: Schema.NullOr(Vm),
  tokenHash: Schema.NullOr(Schema.String),

  /** Prompts no runner has been given yet. */
  prompts: Schema.Array(Schema.String),
  /** The agent the next VM runs as. */
  nextAgent: Schema.NullOr(AgentName),
  messageIds: Schema.Array(Schema.String),
  /** When the newest message was said, in the source app's time; `null`: it does not tell. */
  askedAt: Schema.NullOr(At),
  /** Prompts given to the runner whose turn has not ended, oldest first. */
  openPrompts: Schema.Array(Schema.String),
  turnStartedAt: Schema.NullOr(At),
  finishing: Schema.NullOr(Finishing),
  work: WorkState,
  /** When an unreported push counts as at risk. */
  workDueAt: Schema.NullOr(At),
  /** Part of the current rescue failed: what was uploaded is not all of it. */
  rescueFailed: Schema.Boolean,
  riskAnnounced: Schema.Boolean,
  /** The runner's process ended, and its VM is kept only for the work on it. */
  runnerDead: Schema.Boolean,
  lingerUntil: Schema.NullOr(At),
  stop: Schema.NullOr(Schema.Struct({ reason: StopReason, requestedAt: At, graceUntil: At })),

  runnerSeq: Schema.Int,
  commandSeq: Schema.Int,
  commands: Schema.Array(Schema.Struct({ seq: Schema.Int, command: ControlCommand })),
  lastFrameAt: At,
  silentSince: Schema.NullOr(At),
  /** The tool call in progress, if any (absent on records from before it was tracked). */
  activity: Schema.optionalKey(Schema.NullOr(Activity)),
  /** The models of the latest finished turn. */
  models: Schema.optionalKey(Schema.NullOr(ModelObservation)),
  /** The models observed so far in the running turn (live, from the runner); `null` between turns. */
  liveModels: Schema.optionalKey(Schema.NullOr(ModelObservation)),
  /** The checkout as the runner read it from git at the latest finished turn. */
  inspected: Schema.optionalKey(Schema.NullOr(CheckoutObservation)),
  /** A finished turn's result already reported the pull request: later turns update it, they do not open it. */
  pullRequestReported: Schema.optionalKey(Schema.Boolean),
  /** What the latest finished turn reported about the pull request (the session's end repeats it). */
  lastPullRequestChange: Schema.optionalKey(Schema.Literals(["created", "existing", "none"])),

  costUsd: Schema.Finite,
  vmCostUsd: Schema.Finite,
  turns: Schema.Int,
  vmTurns: Schema.Int,

  summary: Schema.String,
  structured: Schema.NullOr(Schema.Json),
  headSha: Schema.NullOr(Schema.String),
  commits: Schema.Int,
  pushed: Schema.Boolean,
  rescue: Schema.NullOr(RescueRef),
  pullRequest: Schema.NullOr(PullRequestRef),
  /** `due`: a push arrived and the pull request is not known yet. */
  pull: Schema.Struct({
    state: Schema.Literals(["idle", "due", "gave_up"]),
    /** Those a rate limit answered are not counted. */
    attempts: Schema.Int,
    nextAt: At,
    /** Until then GitHub refuses; nothing waits for that. */
    limitedUntil: Schema.optionalKey(At),
  }),

  deletions: Schema.Array(Deletion),
  /** Whether every VM so far is verified deleted is `deletions.length === 0`. */
  slotHeld: Schema.Boolean,
  credentialsHeld: Schema.Boolean,
  cooldownDue: Schema.NullOr(Schema.Struct({ until: At, reason: Schema.String })),
  cleanupAt: At,

  eventSeq: Schema.Int,
  /** Committed with the transition, not yet appended to the outbox. */
  pendingEvents: Schema.Array(Schema.Struct({ seq: Schema.Int, body: SessionEventBody })),
  expiryAnnounced: Schema.Boolean,

  createdAt: At,
  startedAt: Schema.NullOr(At),
  updatedAt: At,
  endedAt: Schema.NullOr(At),
  error: Schema.NullOr(SessionErrorInfo),
  handoff: Schema.NullOr(HandoffResult),
});
export type SessionRecord = typeof SessionRecord.Type;

/** What was asked, written once. */
export const SessionInput = Schema.Struct({ requester: Requester, task: Task });
export type SessionInput = typeof SessionInput.Type;

export const MAX_DIGESTS = 20;
export const MAX_DIGEST_CHARS = 50_000;
export const MAX_MESSAGE_IDS = 50;
export const MAX_TEXT_CHARS = 20_000;
/** As much as the HTTP API takes. */
export const MAX_PROMPT_CHARS = 200_000;

export const RECORD = DurableStore.storeKey("session", SessionRecord);
export const INPUT = DurableStore.storeKey("session:input", SessionInput);
export const DIGESTS = DurableStore.storeKey("session:turns", Schema.Array(TurnDigest));
/** Sealed bearer of the current VM, so a restarted engine starts the runner with the same one. */
export const TOKEN = DurableStore.storeKey("session:token", Schema.String);

export interface SessionState {
  readonly record: SessionRecord;
  readonly digests: ReadonlyArray<TurnDigest>;
}
