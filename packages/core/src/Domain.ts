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
  title: Schema.String,
  /** The full prompt context (issue body, comments, guidance) as Markdown. */
  body: Schema.String,
  url: Schema.optionalKey(Schema.String),
  /** Short human identifier used for branch names, e.g. `ENG-42`. */
  identifier: Schema.optionalKey(Schema.String),
});
export type Task = typeof Task.Type;

/** Hints the environment router uses to pick an environment / repo. */
export const RoutingHints = Schema.Struct({
  team: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(Schema.Array(Schema.String)),
  environment: Schema.optionalKey(Schema.String),
  repository: Schema.optionalKey(Schema.String),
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
  },
  UserPrompted: {
    ...SessionRefFields,
    author: Requester,
    body: Schema.String,
  },
  StopRequested: {
    ...SessionRefFields,
  },
});
export type InboundEvent = typeof InboundEvent.Type;
export type SessionStarted = Extract<InboundEvent, { _tag: "SessionStarted" }>;

export interface SessionRef {
  readonly source: string;
  readonly tenantId: string;
  readonly externalSessionId: string;
}

/** The Durable Object name for a session. Stable and URL-safe. */
export const sessionKey = (ref: SessionRef): string =>
  `${ref.source}_${ref.externalSessionId}`.replace(/[^A-Za-z0-9_-]/g, "-");

/** The Durable Object name for a tenant (workspace). */
export const tenantKey = (source: string, tenantId: string): string =>
  `${source}_${tenantId}`.replace(/[^A-Za-z0-9_-]/g, "-");

export interface RepoRef {
  readonly owner: string;
  readonly name: string;
  readonly baseBranch: string;
}

/** Message carried on the Cloudflare Queue from the webhook edge. */
export const QueueMessage = Schema.Struct({
  event: InboundEvent,
  /** Public origin of the Worker that received the webhook. */
  origin: Schema.String,
});
export type QueueMessage = typeof QueueMessage.Type;
