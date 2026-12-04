/** What a session produced, and the sequenced events it emits on the way. */
import * as Schema from "effect/Schema";
import { AgentName } from "./Agent.ts";
import { SessionKey } from "./SessionKey.ts";
import { RepoRef } from "./Domain.ts";

/** How a session (or one turn of it) ended. */
export const SessionOutcome = Schema.Literals([
  "completed",
  "failed",
  "stopped",
  "timed_out",
  "budget_exhausted",
  "rate_limited",
  /** Ended, and the agent asks for a decision (see `outcomeOfResult`). */
  "needs_input",
  "vm_lost",
]);
export type SessionOutcome = typeof SessionOutcome.Type;

const AsksForInput = Schema.Union([
  Schema.Struct({ status: Schema.Literals(["blocked", "needs_input"]) }),
  Schema.Struct({ openQuestions: Schema.NonEmptyArray(Schema.String) }),
]);
const asksForInput = Schema.is(AsksForInput);

/** What a successful turn's structured result says about its outcome, whatever else the agent's schema holds. */
export const outcomeOfResult = (structured: unknown): SessionOutcome =>
  asksForInput(structured) ? "needs_input" : "completed";

export const SessionErrorCode = Schema.Literals([
  "unknown_agent",
  "repository_not_allowed",
  "needs_credentials",
  "claude_auth_expired",
  "claude_auth_mismatch",
  "provision_failed",
  "provision_timeout",
  "no_capacity",
  "rate_limited",
  "budget_exhausted",
  "turn_timeout",
  "session_timeout",
  "vm_lost",
  "work_at_risk",
  "runner_failed",
  "sandbox_isolation_unavailable",
  "internal",
]);
export type SessionErrorCode = typeof SessionErrorCode.Type;

export const SessionErrorInfo = Schema.Struct({ code: SessionErrorCode, message: Schema.String });
export type SessionErrorInfo = typeof SessionErrorInfo.Type;

export const PullRequestRef = Schema.Struct({ number: Schema.Int, url: Schema.String });
export type PullRequestRef = typeof PullRequestRef.Type;

export const RescueKind = Schema.Literals(["git-bundle", "patch"]);
export type RescueKind = typeof RescueKind.Type;

/** Work that could not be pushed, kept in the rescue store. */
export const RescueRef = Schema.Struct({
  kind: RescueKind,
  /** Object key in the rescue store. */
  key: Schema.String,
  bytes: Schema.Int,
  headSha: Schema.NullOr(Schema.String),
  /** Present once the edge minted a signed link. */
  url: Schema.optionalKey(Schema.String),
});
export type RescueRef = typeof RescueRef.Type;

export const SessionCost = Schema.Struct({
  usd: Schema.Finite,
  turns: Schema.Int,
  /** True on a subscription: the SDK's price estimate, not a bill. */
  estimated: Schema.Boolean,
});
export type SessionCost = typeof SessionCost.Type;

export const HandoffResult = Schema.Struct({
  outcome: SessionOutcome,
  agent: AgentName,
  /** The agent's final message. */
  summary: Schema.String,
  repo: RepoRef,
  branch: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  commits: Schema.Int,
  pushed: Schema.Boolean,
  pullRequest: Schema.NullOr(PullRequestRef),
  rescue: Schema.NullOr(RescueRef),
  /** Result matching the agent's `outputSchema`; `null` when it declares none or produced none. */
  structured: Schema.NullOr(Schema.Json),
  cost: SessionCost,
  durationSeconds: Schema.Finite,
  vms: Schema.Int,
  error: Schema.NullOr(SessionErrorInfo),
  /** Agents this result may be handed to. */
  canHandOffTo: Schema.optionalKey(Schema.Array(AgentName)),
});
export type HandoffResult = typeof HandoffResult.Type;

/** What the MCP proxy did with a tool call. */
export const McpDecision = Schema.Literals(["allowed", "denied"]);
export type McpDecision = typeof McpDecision.Type;

/** The payload of one outbound event. */
export const SessionEventBody = Schema.TaggedUnion({
  Thought: { text: Schema.String, ephemeral: Schema.Boolean },
  Action: { tool: Schema.String, parameter: Schema.String, result: Schema.optionalKey(Schema.String) },
  Message: { text: Schema.String },
  /** Audit: one `tools/call` at the MCP proxy. Never its arguments or result. */
  McpCall: { server: Schema.String, tool: Schema.String, decision: McpDecision },
  Warning: { text: Schema.String },
  Link: { label: Schema.String, url: Schema.String },
  AuthRequired: {
    url: Schema.String,
    providerName: Schema.String,
    text: Schema.String,
    userId: Schema.optionalKey(Schema.String),
  },
  /** Claude refused (or is about to refuse) work; `resetsAt` is epoch ms. */
  RateLimited: { text: Schema.String, resetsAt: Schema.NullOr(Schema.Int) },
  /** One turn ended and was pushed; the session may continue. `text` is the answer. */
  TurnCompleted: { text: Schema.String, isError: Schema.Boolean, handoff: HandoffResult },
  Completed: { handoff: HandoffResult },
  Failed: { handoff: HandoffResult },
  Stopped: { handoff: HandoffResult },
});
export type SessionEventBody = typeof SessionEventBody.Type;

/** One event of a session; `seq` is gapless from 1 and is the receiver's dedupe key. */
export const SessionEvent = Schema.Struct({
  sessionKey: SessionKey,
  seq: Schema.Int,
  /** Epoch ms. */
  at: Schema.Int,
  body: SessionEventBody,
  /** The requester's opaque metadata, echoed. */
  metadata: Schema.Record(Schema.String, Schema.String),
});
export type SessionEvent = typeof SessionEvent.Type;

/** Public `type` strings of the HTTP contract. */
export const SESSION_EVENT_TYPE = {
  Thought: "thought",
  Action: "action",
  Message: "message",
  McpCall: "mcp_call",
  Warning: "warning",
  Link: "link",
  AuthRequired: "auth_required",
  RateLimited: "rate_limited",
  TurnCompleted: "turn_completed",
  Completed: "session.completed",
  Failed: "session.failed",
  Stopped: "session.stopped",
} as const satisfies Record<SessionEventBody["_tag"], string>;
export type SessionEventType = (typeof SESSION_EVENT_TYPE)[SessionEventBody["_tag"]];

const TERMINAL: ReadonlySet<SessionEventBody["_tag"]> = new Set(["Completed", "Failed", "Stopped"]);
export const isTerminalEvent = (body: SessionEventBody): boolean => TERMINAL.has(body._tag);

/** Delivery class: progress may be dropped, everything that changes state may not. */
export type DeliveryClass = "required" | "best_effort";
export const deliveryClass = (body: SessionEventBody): DeliveryClass =>
  body._tag === "Thought" || body._tag === "Action" || body._tag === "McpCall" ? "best_effort" : "required";
