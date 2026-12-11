/** What anyone may learn of a session: no secrets, plain data. */
import {
  CheckoutObservation,
  AgentName,
  EventOutbox,
  HandoffResult,
  ModelObservation,
  PullRequestRef,
  RepoRef,
  SessionCost,
  SessionErrorInfo,
  type SessionEvent,
  SessionKey,
  SessionOutcome,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { type SessionRecord, type SessionState, SessionStatus } from "../Record.ts";
import { RescueLinks } from "../services.ts";
import { type Op, SessionCommit } from "./SessionCommit.ts";

export const SessionView = Schema.Struct({
  sessionKey: SessionKey,
  externalSessionId: Schema.String,
  agent: AgentName,
  status: SessionStatus,
  repo: RepoRef,
  branch: Schema.String,
  pullRequest: Schema.NullOr(PullRequestRef),
  cost: SessionCost,
  createdAt: Schema.Int,
  startedAt: Schema.NullOr(Schema.Int),
  updatedAt: Schema.Int,
  lastEventSeq: Schema.Int,
  /** The last result; `null` while the session is open. */
  handoff: Schema.NullOr(HandoffResult),
  outcome: Schema.NullOr(SessionOutcome),
  error: Schema.NullOr(SessionErrorInfo),
  sandboxId: Schema.NullOr(Schema.String),
  /** Every VM the session had is verified deleted. */
  vmDeleted: Schema.Boolean,
  /** The VM waits for a follow-up. */
  lingering: Schema.Boolean,
  metadata: Schema.Record(Schema.String, Schema.String),
  /** The integration's own, for the integration alone. */
  meta: Schema.Record(Schema.String, Schema.String),
  /** Events the receiver never took. */
  undelivered: Schema.Int,
  /** The receiver wants nothing more. */
  receiverGone: Schema.Boolean,
  /** Runner liveness: the last control frame (heartbeats included); null without a live runner. */
  heartbeatAt: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  /** The tool call in progress, as a fixed label. */
  activity: Schema.optionalKey(Schema.NullOr(Schema.Struct({ label: Schema.String, startedAt: Schema.Int }))),
  /** The latest finished turn's models. */
  models: Schema.optionalKey(Schema.NullOr(ModelObservation)),
  /** The running turn's models so far (live from the runner); `null` between turns. */
  turnModels: Schema.optionalKey(Schema.NullOr(ModelObservation)),
  /** The checkout as the runner read it from git at the latest finished turn. */
  inspected: Schema.optionalKey(Schema.NullOr(CheckoutObservation)),
  /** The session waits for something outside it and starts on its own at `until` (epoch ms). */
  waiting: Schema.optionalKey(Schema.NullOr(Schema.Struct({ reason: Schema.Literal("boat_start_limit"), until: Schema.Int }))),
});
export type SessionView = typeof SessionView.Type;

/** What the proxies learn about a session from its bearer. */
export interface SessionGrant {
  readonly sessionKey: SessionKey;
  readonly source: string;
  readonly tenantId: string;
  readonly requesterId: string;
  readonly agent: string;
  readonly auth: SessionRecord["auth"];
  readonly repo: { readonly owner: string; readonly name: string };
  readonly branch: string;
  readonly push: boolean;
  readonly costUsd: number;
  readonly maxBudgetUsd: number;
  /** MCP servers of the agent, with its own narrowing. */
  readonly mcp: SessionRecord["mcp"];
  readonly depth: number;
  /** The generation of the branch's write lease this session holds; `null`: none (it may not write the branch). */
  readonly leaseGeneration: number | null;
}

export const grantOf = (record: SessionRecord): SessionGrant => ({
  sessionKey: record.key,
  source: record.source,
  tenantId: record.tenantId,
  requesterId: record.requesterId,
  agent: record.agent,
  auth: record.auth,
  repo: { owner: record.repo.owner, name: record.repo.name },
  branch: record.branch,
  push: record.push,
  costUsd: record.costUsd,
  maxBudgetUsd: record.limits.maxBudgetUsd,
  mcp: record.mcp,
  depth: record.depth,
  leaseGeneration: record.lease !== undefined && record.lease !== null && !record.lease.released ? record.lease.generation : null,
});

export interface EventPage {
  readonly events: ReadonlyArray<SessionEvent>;
  /** Oldest event still kept. */
  readonly firstSeq: number;
  readonly lastSeq: number;
}

export const MAX_EVENTS_PAGE = 200;

export class SessionViews extends Context.Service<
  SessionViews,
  {
    readonly of: (state: SessionState) => Op<SessionView>;
    readonly orNull: (state: SessionState | null) => Op<SessionView | null>;
    /** Events with `seq > after`, oldest first; `null`: no such session. */
    readonly events: (after: number, limit: number) => Op<EventPage | null>;
    /** The event, its rescued work behind a signed link. */
    readonly linked: (event: SessionEvent, origin: string) => Effect.Effect<SessionEvent>;
  }
>()("@sortie/session/SessionViews") {}

export const layerSessionViews: Layer.Layer<SessionViews, never, SessionCommit | EventOutbox | RescueLinks> =
  Layer.effect(
    SessionViews,
    Effect.gen(function* () {
      const { load } = yield* SessionCommit;
      const outbox = yield* EventOutbox;
      const links = yield* RescueLinks;

      const withLink = (handoff: HandoffResult, origin: string): Effect.Effect<HandoffResult> => {
        const { rescue } = handoff;
        return rescue === null
          ? Effect.succeed(handoff)
          : Effect.map(links.sign(rescue.key, origin), (url) => ({ ...handoff, rescue: { ...rescue, url } }));
      };

      const linked = (event: SessionEvent, origin: string): Effect.Effect<SessionEvent> => {
        const { body } = event;
        return "handoff" in body
          ? Effect.map(withLink(body.handoff, origin), (handoff) => ({ ...event, body: { ...body, handoff } }))
          : Effect.succeed(event);
      };

      const view = ({ record }: SessionState): Op<SessionView> =>
        Effect.gen(function* () {
          const delivery = yield* outbox.state;
          const handoff = record.handoff === null ? null : yield* withLink(record.handoff, record.origin);
          return {
            sessionKey: record.key,
            externalSessionId: record.externalSessionId,
            agent: record.agent,
            status: record.status,
            repo: record.repo,
            branch: record.branch,
            pullRequest: record.pullRequest,
            cost: { usd: record.costUsd, turns: record.turns, estimated: record.auth !== "api_key" },
            createdAt: record.createdAt,
            startedAt: record.startedAt,
            updatedAt: record.updatedAt,
            lastEventSeq: record.eventSeq,
            handoff,
            outcome: handoff?.outcome ?? null,
            error: record.error,
            sandboxId: record.vm?.sandboxId ?? null,
            vmDeleted: record.vm === null && record.deletions.length === 0,
            lingering: record.status === "running" && record.openPrompts.length === 0,
            metadata: record.metadata,
            meta: record.meta,
            undelivered: delivery.abandoned,
            receiverGone: delivery.closed,
            heartbeatAt: record.vm !== null && (record.status === "running" || record.status === "stopping") ? record.lastFrameAt : null,
            activity: record.status === "running" ? record.activity ?? null : null,
            models: record.models ?? null,
            turnModels: record.status === "running" || record.status === "stopping" ? record.liveModels ?? null : null,
            inspected: record.inspected ?? null,
            waiting: (record.status === "queued" || record.status === "provisioning") && (record.startLimitUntil ?? null) !== null
              ? { reason: "boat_start_limit" as const, until: record.startLimitUntil! }
              : null,
          };
        });

      return SessionViews.of({
        of: view,
        orNull: (state) => (state === null ? Effect.succeed(null) : view(state)),
        events: (after, limit) =>
          Effect.gen(function* () {
            const state = yield* load;
            if (state === null) return null;
            const stored = yield* outbox.after(after, Math.max(1, Math.min(limit, MAX_EVENTS_PAGE)));
            const events = yield* Effect.forEach(stored, (event) => linked(event, state.record.origin));
            const { firstSeq, lastSeq } = yield* outbox.state;
            return { events, firstSeq, lastSeq };
          }),
        linked,
      });
    }),
  );
