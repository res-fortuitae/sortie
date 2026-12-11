/** The `/v1` contract, shared by the server and the client. */
import {
  AgentName,
  HandoffResult,
  McpServerName,
  CheckoutObservation,
  ModelObservation,
  PullRequestRef,
  RepoRef,
  Requester,
  SESSION_EVENT_TYPE,
  SessionCost,
  SessionErrorInfo,
  SessionMcpCredential,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import { Wire } from "./Errors.ts";
import { PublicEvent } from "./Events.ts";

const text = (max: number) => Schema.NonEmptyString.check(Schema.isMaxLength(max));

export const SessionId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)).pipe(Schema.brand("SessionId"));
export type SessionId = typeof SessionId.Type;

export const SessionStatus = Schema.Literals([
  "queued",
  "starting",
  "running",
  /** The VM is kept for a follow-up. */
  "waiting",
  "stopping",
  "completed",
  "failed",
  "stopped",
]);
export type SessionStatus = typeof SessionStatus.Type;

export const isTerminalStatus = (status: SessionStatus): boolean =>
  status === "completed" || status === "failed" || status === "stopped";

/** Event types a callback may ask for; the state-changing ones are always delivered. */
export const CallbackEventFilter = Schema.Literals(["*", ...Object.values(SESSION_EVENT_TYPE)]);

export const Metadata = Schema.Record(
  Schema.String.check(Schema.isMaxLength(64)),
  Schema.String.check(Schema.isMaxLength(1024)),
).check(Schema.isMaxProperties(32));

/** Well over any deployment's own limit, which answers `depth_exceeded`. */
export const MAX_REQUESTED_DEPTH = 1000;

export const CreateSession = Schema.Struct({
  agent: text(64),
  prompt: text(200_000),
  /** Branch and pull request title; default: the prompt's first line. */
  title: Schema.optionalKey(text(300)),
  /** `owner/name`; must be allowed by the agent. */
  repository: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/), Schema.isMaxLength(200))),
  baseBranch: Schema.optionalKey(text(200)),
  /** Default: the configured owner. */
  requester: Schema.optionalKey(Requester),
  /** Opaque; echoed on every event. */
  metadata: Schema.optionalKey(Metadata),
  callback: Schema.optionalKey(
    Schema.Struct({ url: text(2048), events: Schema.optionalKey(Schema.Array(CallbackEventFilter)) }),
  ),
  /** Credentials of this session only; sealed, deleted at its end, never echoed. */
  mcp: Schema.optionalKey(Schema.Record(McpServerName, SessionMcpCredential)),
  /** Sessions between a person and this one: `x-sortie-depth` as the requester received it. Default 0. */
  depth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_REQUESTED_DEPTH }))),
  /**
   * The branch to write instead of a new session branch (a requester's existing work target). It must not be the base
   * or default branch; the agent must push. Check the server's `work_target` capability first: servers that predate it
   * ignore the field (and would write a new session branch).
   */
  workBranch: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/))),
  /** Compare-and-swap base for `workBranch`: its remote head must be exactly this commit, or the session fails `work_target_moved`. */
  expectedHead: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/)))),
  /**
   * Read-only agents: the commit the base branch must be at when the session checks it out (the reviewed candidate).
   * The runner refuses any other checkout (`work_target_moved`) and reports the HEAD it actually had in
   * `handoff.inspected`. Needs the server's `inspect_target` capability.
   */
  inspectHead: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/))),
});
export type CreateSession = typeof CreateSession.Type;

export const SessionAccepted = Schema.Struct({
  sessionId: SessionId,
  status: SessionStatus,
  agent: AgentName,
  /** Path of the session resource. */
  url: Schema.String,
});
export type SessionAccepted = typeof SessionAccepted.Type;

export const SendMessage = Schema.Struct({
  text: text(200_000),
  /** Repeats are dropped. */
  messageId: text(255),
  author: Schema.optionalKey(Requester),
  /** As in `create`: a session's credentials are deleted when it ends, so a follow-up brings new ones. */
  mcp: Schema.optionalKey(Schema.Record(McpServerName, SessionMcpCredential)),
});
export type SendMessage = typeof SendMessage.Type;

export const MessageAccepted = Schema.Struct({ status: SessionStatus });
export type MessageAccepted = typeof MessageAccepted.Type;

export const StopAccepted = Schema.Struct({ sessionId: SessionId, status: Schema.Literal("stopping") });
export type StopAccepted = typeof StopAccepted.Type;

export const SessionView = Schema.Struct({
  sessionId: SessionId,
  agent: AgentName,
  status: SessionStatus,
  repo: Schema.NullOr(RepoRef),
  branch: Schema.NullOr(Schema.String),
  pullRequest: Schema.NullOr(PullRequestRef),
  cost: SessionCost,
  startedAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  lastEventSeq: Schema.Int,
  /** An event could not be delivered, or the receiver answered 410. */
  callbackFailed: Schema.Boolean,
  metadata: Schema.Record(Schema.String, Schema.String),
  handoff: Schema.NullOr(HandoffResult),
  error: Schema.NullOr(SessionErrorInfo),
  /** Epoch ms of the runner's last control frame (its heartbeat); null without a live runner. Absent from older servers. */
  heartbeatAt: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  /** The tool call in progress as a fixed label (tool and first command word), never arguments. */
  activity: Schema.optionalKey(Schema.NullOr(Schema.Struct({ label: Schema.String, startedAt: Schema.Int }))),
  /** The latest finished turn's requested, reported and executed models. */
  models: Schema.optionalKey(Schema.NullOr(ModelObservation)),
  /** The running turn's models observed so far (live); null between turns. Needs `live_models`. */
  turnModels: Schema.optionalKey(Schema.NullOr(ModelObservation)),
  /** The checkout the runner read from git at the latest finished turn. Needs `inspect_target`. */
  inspected: Schema.optionalKey(Schema.NullOr(CheckoutObservation)),
  /** The session waits for Boat's hourly VM start limit and starts on its own at `until` (epoch ms). */
  waiting: Schema.optionalKey(Schema.NullOr(Schema.Struct({ reason: Schema.Literal("boat_start_limit"), until: Schema.Int }))),
});
export type SessionView = typeof SessionView.Type;

export const EventsPage = Schema.Struct({
  events: Schema.Array(PublicEvent),
  /** Oldest seq still kept: more than `after + 1` means some were dropped. */
  firstSeq: Schema.Int,
  lastSeq: Schema.Int,
});
export type EventsPage = typeof EventsPage.Type;

export const AgentView = Schema.Struct({
  name: AgentName,
  description: Schema.String,
  environment: Schema.String,
});
/** Protocol capabilities a server supports; requesters must not rely on a feature the list does not name. */
export const SERVER_CAPABILITIES = [
  "work_target",
  "models",
  "activity",
  /** The control plane holds one write lease per repository branch and enforces it on every push and PR write. */
  "branch_lease",
  /** `inspectHead` is honoured and the runner reports the checked-out commit (`handoff.inspected`). */
  "inspect_target",
  /** `turnModels` is reported live while a turn runs. */
  "live_models",
  /** Pull requests carry GitHub's `draft` flag and `handoff.pullRequestChange`. */
  "pr_draft",
] as const;
export const AgentList = Schema.Struct({
  agents: Schema.Array(AgentView),
  /** Absent from servers that predate it: treat as none. */
  capabilities: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type AgentList = typeof AgentList.Type;

/** The key that signed the request. */
export class ApiCaller extends Context.Service<ApiCaller, { readonly keyId: string }>()("@sortie/client/ApiCaller") {}

/** HMAC over timestamp, method, path, query, idempotency key and body. */
export class Authorization extends HttpApiMiddleware.Service<Authorization, { provides: ApiCaller }>()(
  "@sortie/client/Authorization",
  {
    error: [Wire.Unauthenticated, Wire.PayloadTooLarge, Wire.Unavailable],
    requiredForClient: true,
  },
) {}

/** Schema failures as `malformed_request`. */
export class RequestValidation extends HttpApiMiddleware.Service<RequestValidation>()(
  "@sortie/client/RequestValidation",
  { error: Wire.MalformedRequest },
) {}

/** The route has no idempotency key of its own: a signature is accepted once. */
export class SignatureOnce extends Context.Reference<boolean>("@sortie/client/SignatureOnce", {
  defaultValue: () => false,
}) {}

const IdempotencyKey = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,255}$/));
const replayed = { "idempotent-replayed": Schema.optionalKey(Schema.Literal("true")) };
const params = { id: SessionId };

export class SessionsGroup extends HttpApiGroup.make("sessions")
  .add(
    HttpApiEndpoint.post("create", "/v1/sessions", {
      headers: { "idempotency-key": IdempotencyKey },
      payload: CreateSession,
      success: HttpApiSchema.WithHeaders(SessionAccepted.pipe(HttpApiSchema.status(202)), replayed),
      error: [
        Wire.RequesterNotAllowed,
        Wire.AgentNotFound,
        Wire.RepositoryNotAllowed,
        Wire.CallbackNotAllowed,
        Wire.McpServerNotAllowed,
        Wire.DepthExceeded,
        Wire.KeyReused,
        Wire.RequestInProgress,
      ],
    }),
    HttpApiEndpoint.post("message", "/v1/sessions/:id/messages", {
      params,
      payload: SendMessage,
      success: HttpApiSchema.WithHeaders(MessageAccepted.pipe(HttpApiSchema.status(202)), replayed),
      error: [
        Wire.RequesterNotAllowed,
        Wire.SessionNotFound,
        Wire.RepositoryNotAllowed,
        Wire.McpServerNotAllowed,
        Wire.KeyReused,
        Wire.RequestInProgress,
      ],
    }),
    HttpApiEndpoint.post("stop", "/v1/sessions/:id/stop", {
      params,
      success: [StopAccepted.pipe(HttpApiSchema.status(202)), SessionView],
      error: Wire.SessionNotFound,
    }).annotate(SignatureOnce, true),
    HttpApiEndpoint.get("get", "/v1/sessions/:id", {
      params,
      success: SessionView,
      error: Wire.SessionNotFound,
    }),
    HttpApiEndpoint.get("events", "/v1/sessions/:id/events", {
      params,
      query: {
        after: Schema.optionalKey(Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
        limit: Schema.optionalKey(
          Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 500 })),
        ),
      },
      success: EventsPage,
      error: Wire.SessionNotFound,
    }),
  )
  // The last one runs first.
  .middleware(RequestValidation)
  .middleware(Authorization) {}

export class AgentsGroup extends HttpApiGroup.make("agents")
  .add(HttpApiEndpoint.get("list", "/v1/agents", { success: AgentList }))
  .middleware(RequestValidation)
  .middleware(Authorization) {}

export class SortieApi extends HttpApi.make("sortie").add(SessionsGroup, AgentsGroup) {}
