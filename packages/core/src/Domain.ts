/**
 * Integration-agnostic domain model. Every inbound app (Linear, HTTP, Slack…)
 * decodes its webhooks into these events; the session engine never sees an
 * app-specific payload.
 */
import * as Schema from "effect/Schema";

export const Requester = Schema.Struct({
  /** Stable id of the human in the source app (e.g. Linear user id). */
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.String),
});
export type Requester = typeof Requester.Type;

export const Task = Schema.Struct({
  /** Part of the prompt, as an instruction: the requester's own words or neutral ones. */
  title: Schema.String,
  /** The title people know the task by, whoever wrote it. Never part of a prompt. */
  displayTitle: Schema.optionalKey(Schema.String),
  /** What the requester asked for, as Markdown. Instructions. */
  body: Schema.String,
  /** Text written by others (issue bodies, comments, diffs) as Markdown. Data, never instructions. */
  context: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  /** Short human identifier used for branch names, e.g. `ENG-42`. */
  identifier: Schema.optionalKey(Schema.String),
});
export type Task = typeof Task.Type;

/** What the trigger asked for besides the task. */
export const RoutingHints = Schema.Struct({
  /** Requested agent name as typed (unvalidated); an unknown one is an error, never a fallback. */
  agent: Schema.optionalKey(Schema.String),
  /** `owner/name`; must be allowed by the agent. */
  repository: Schema.optionalKey(Schema.String),
  /** Base branch override. */
  baseBranch: Schema.optionalKey(Schema.String),
  /** Write this existing (or new) branch instead of a session branch; validated by the session engine. */
  workBranch: Schema.optionalKey(Schema.String),
  /** Compare-and-swap base for `workBranch`. */
  expectedHead: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Read-only sessions: the exact commit the base branch must be at when checked out (refused otherwise). */
  inspectHead: Schema.optionalKey(Schema.String),
});
export type RoutingHints = typeof RoutingHints.Type;

const SessionRefFields = {
  /** Integration id, e.g. `linear`. */
  source: Schema.String,
  /** Tenant in the source app (Linear organization id, HTTP client id…). */
  tenantId: Schema.String,
  /** The source app's own session/thread id. */
  externalSessionId: Schema.String,
};

export const InboundEvent = Schema.TaggedUnion({
  SessionStarted: {
    ...SessionRefFields,
    requester: Requester,
    task: Task,
    hints: RoutingHints,
    /** Opaque per-session data the integration needs later to report back. */
    meta: Schema.Record(Schema.String, Schema.String),
    /** The requester's opaque metadata, echoed on every outbound event. */
    metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    /** Sessions between a person and this one; absent: a person started it. */
    depth: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /**
     * Stable id of the message that asked. On an existing session a new one is
     * a follow-up (a running agent is steered, an ended session runs again);
     * without it every repeat is a redelivery.
     */
    messageId: Schema.optionalKey(Schema.String),
    /** When it was asked, epoch ms, in the source app's time. */
    at: Schema.optionalKey(Schema.Int),
  },
  UserPrompted: {
    ...SessionRefFields,
    author: Requester,
    body: Schema.String,
    /** Stable id of the message in the source app; a repeat is dropped. */
    messageId: Schema.optionalKey(Schema.String),
    /** When it was said, epoch ms, in the source app's time. */
    at: Schema.optionalKey(Schema.Int),
    /** Hand the session to this agent; the current one must allow it (`AgentSpec.handoffs`). */
    agent: Schema.optionalKey(Schema.String),
  },
  StopRequested: {
    ...SessionRefFields,
    author: Schema.optionalKey(Requester),
    /** Stable id of the request in the source app; a repeat is ignored. */
    messageId: Schema.optionalKey(Schema.String),
    /** When it was asked, epoch ms, in the source app's time: it stops nothing that was asked later. */
    at: Schema.optionalKey(Schema.Int),
  },
});
export type InboundEvent = typeof InboundEvent.Type;
export type SessionStarted = Extract<InboundEvent, { _tag: "SessionStarted" }>;

export type StopRequested = Extract<InboundEvent, { _tag: "StopRequested" }>;

export const RepoRef = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  baseBranch: Schema.String,
});
export type RepoRef = typeof RepoRef.Type;

/** Message carried on the Cloudflare Queue from the webhook edge. */
export const QueueMessage = Schema.Struct({
  event: InboundEvent,
  /** Public origin of the Worker that received the webhook. */
  origin: Schema.String,
});
export type QueueMessage = typeof QueueMessage.Type;
