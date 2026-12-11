import { resultMarkdown } from "@sortie/core/ResultText";
import { Crypto, IntegrationError, sessionKey, TenantTokens, TriggerAllowlist } from "@sortie/core";
import type {
  HandoffResult,
  InboundEvent,
  InstallFlow,
  Integration,
  Reporter,
  ReporterContext,
  SessionEvent,
  SessionEventBody,
  SessionStarted,
  TriggerNotAllowed,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type { LinearSettings } from "./Config.ts";
import { decodeData, fail, makeApi } from "./Api.ts";
import { chosen, decodeWebhook, labelAgents, labelRepositories, markedRepository, parseMarkers, severalAgents, SOURCE, UNKNOWN_USER } from "./Webhook.ts";

export class LinearIntegration extends Context.Service<LinearIntegration, Integration>()("LinearIntegration") {}

const ACKNOWLEDGE_TEXT = "Preparing this task…";
export const ACKNOWLEDGE_TIMEOUT = "4 seconds";
export const OAUTH_SCOPES = "read,write,app:assignable,app:mentionable";

export const AGENT_ACTIVITY_CREATE = `mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
  agentActivityCreate(input: $input) { success }
}`;

export const AGENT_SESSION_UPDATE = `mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
  agentSessionUpdate(id: $id, input: $input) { success }
}`;

const VIEWER_QUERY = `query { viewer { id } organization { id name } }`;

/**
 * Linear's webhook issue payload has no labels, so `created` sessions look them
 * up in `enrich` (queue consumer, best effort — never on the webhook deadline).
 */
export const ISSUE_LABELS_QUERY = `query IssueLabels($id: String!) {
  issue(id: $id) { description creator { id } labels { nodes { name } } project { labels { nodes { name } } } }
}`;
const ISSUE_LABELS_TIMEOUT = "15 seconds";
/** Linear wants its answer in 5 seconds. */
export const REFUSAL_TIMEOUT = "2 seconds";
/** How a comment or an issue names its agent. */
export const USAGE =
  "Mention me as `@App <agent> <what to do>`, with the agent's name as the first word, write `agent:<name>` anywhere in your request (or in the description of an issue you wrote and delegate to me), or put a single `agent:<name>` label on the issue or its project.";
export const REFUSAL_TEXT = "You are not allowed to start Sortie. Only its owner is.";

/**
 * Agent names no registry knows, so the session is refused with an explanation
 * instead of falling through to the default agent.
 */
export const UNREADABLE_LABELS = "(the issue's labels could not be read; try again)";
const ambiguousLabels = (agents: ReadonlyArray<string>) => `(the issue has several agent labels: ${agents.join(", ")})`;

/** Every GraphQL document the integration sends (checked against Linear's schema in tests). */
export const GRAPHQL_DOCUMENTS = {
  AGENT_ACTIVITY_CREATE,
  AGENT_SESSION_UPDATE,
  VIEWER_QUERY,
  ISSUE_LABELS_QUERY,
} as const;

/** `agentActivityCreate` content payloads. */
export type ActivityContent =
  | { readonly type: "thought"; readonly body: string }
  | { readonly type: "action"; readonly action: string; readonly parameter: string; readonly result?: string }
  | { readonly type: "response"; readonly body: string }
  | { readonly type: "error"; readonly body: string }
  | { readonly type: "elicitation"; readonly body: string };

export interface ActivityInput {
  /** UUID v4; a repeat of one Linear has is the same activity. */
  readonly id?: string;
  readonly agentSessionId: string;
  readonly content: ActivityContent;
  readonly ephemeral?: boolean;
  readonly signal?: string;
  readonly signalMetadata?: Record<string, string>;
}

export interface PlanEntry {
  readonly content: string;
  readonly status: "pending" | "inProgress" | "completed" | "canceled";
}

/** `AgentSessionUpdateInput`, the fields the integration sets. */
export interface SessionUpdate {
  readonly plan?: ReadonlyArray<PlanEntry>;
  readonly addedExternalUrls?: ReadonlyArray<{ readonly label: string; readonly url: string }>;
}

/** Linear accepts up to 250,000 characters. */
const MAX_BODY_CHARS = 100_000;
const MAX_RESULT_CHARS = 2_000;
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}\n\n[truncated]`);

const PLAN_STEPS = ["Prepare the sandbox", "Work on the task", "Push the work"] as const;
const plan = (...statuses: readonly [PlanEntry["status"], PlanEntry["status"], PlanEntry["status"]]): ReadonlyArray<PlanEntry> =>
  PLAN_STEPS.map((content, i) => ({ content, status: statuses[i] ?? "pending" }));

/** Re-sent whole; `undefined` leaves the plan as it is. */
const planFor = (seq: number, body: SessionEventBody): ReadonlyArray<PlanEntry> | undefined => {
  switch (body._tag) {
    case "Completed":
      return plan("completed", "completed", "completed");
    case "Stopped":
      return plan("completed", "canceled", body.handoff.pushed ? "completed" : "canceled");
    case "Failed":
      return plan(body.handoff.vms > 0 ? "completed" : "canceled", "canceled", body.handoff.pushed ? "completed" : "canceled");
    default:
      return seq === 1 ? plan("completed", "inProgress", "pending") : undefined;
  }
};

const handoffLinks = (handoff: HandoffResult) => [
  ...(handoff.pullRequest === null
    ? []
    : [{ label: `Pull request #${handoff.pullRequest.number}`, url: handoff.pullRequest.url }]),
  ...(handoff.rescue?.url === undefined ? [] : [{ label: "Rescued work (not pushed)", url: handoff.rescue.url }]),
];

/** What an outbound event changes on the session itself. */
const sessionUpdateOf = (seq: number, body: SessionEventBody): SessionUpdate | undefined => {
  const steps = planFor(seq, body);
  const links =
    body._tag === "Link"
      ? [{ label: body.label, url: body.url }]
      : body._tag === "TurnCompleted" || body._tag === "Completed" || body._tag === "Failed" || body._tag === "Stopped"
        ? handoffLinks(body.handoff)
        : [];
  if (steps === undefined && links.length === 0) return undefined;
  return { ...(steps === undefined ? {} : { plan: steps }), ...(links.length === 0 ? {} : { addedExternalUrls: links }) };
};

/** The one activity an outbound event posts, if any. */
const activityOf = (body: SessionEventBody): Omit<ActivityInput, "agentSessionId"> | undefined => {
  const prose = (type: "thought" | "response" | "error", text: string) => ({ content: { type, body: clip(text, MAX_BODY_CHARS) } });
  switch (body._tag) {
    case "Thought":
      return { ...prose("thought", body.text), ...(body.ephemeral ? { ephemeral: true } : {}) };
    case "Action": {
      const content = { type: "action" as const, action: body.tool, parameter: body.parameter };
      // A running call is replaced by the next activity; its result stays.
      return body.result === undefined
        ? { content, ephemeral: true }
        : { content: { ...content, result: clip(body.result, MAX_RESULT_CHARS) } };
    }
    case "Message":
      // `continue` keeps the turn active: more work follows.
      return { ...prose("response", body.text), signal: "continue" };
    case "Warning":
    case "RateLimited":
      return prose("thought", body.text);
    case "AuthRequired":
      return {
        content: { type: "elicitation", body: body.text },
        signal: "auth",
        signalMetadata: {
          url: body.url,
          providerName: body.providerName,
          ...(body.userId === undefined ? {} : { userId: body.userId }),
        },
      };
    case "TurnCompleted":
      return prose(body.isError ? "error" : "response", body.isError ? body.text : resultMarkdown(body.text, body.handoff.structured));
    case "Failed":
      return prose("error", body.handoff.error?.message ?? (body.handoff.summary.trim() || "The session failed."));
    case "Stopped":
      return prose("response", resultMarkdown(body.handoff.summary, body.handoff.structured).trim() || "Stopped.");
    // `Link` is on the session; the last TurnCompleted already carried the answer.
    case "Link":
    case "Completed":
    case "McpCall":
      return undefined;
  }
};

/** A UUID v4 that is always the same for the same name. */
const uuidOf = (name: string) =>
  Crypto.sha256Hex(name).pipe(
    Effect.map((hex) =>
      [hex.slice(0, 8), hex.slice(8, 12), `4${hex.slice(13, 16)}`, `a${hex.slice(17, 20)}`, hex.slice(20, 32)].join("-"),
    ),
  );

const MutationResult = (field: string) =>
  Schema.Struct({
    [field]: Schema.NullOr(Schema.Struct({ success: Schema.Boolean })),
  });

const LabelNames = Schema.Struct({ nodes: Schema.Array(Schema.Struct({ name: Schema.String })) });

const IssueLabelsResult = Schema.Struct({
  issue: Schema.Struct({
    description: Schema.optional(Schema.NullOr(Schema.String)),
    creator: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
    labels: LabelNames,
    project: Schema.optional(Schema.NullOr(Schema.Struct({ labels: LabelNames }))),
  }),
});

/**
 * A delegation's instruction is the issue: when the person delegating wrote it, its `agent:` and `repo:` count as
 * theirs. Someone else's description stays data.
 */
const withDescriptionMarkers = (
  event: SessionStarted,
  description: string | null | undefined,
  creatorId: string | undefined,
): SessionStarted => {
  if (event.meta["delegated"] !== "true" || !description || creatorId === undefined || creatorId !== event.requester.id) {
    return event;
  }
  const markers = parseMarkers(description);
  const agent = chosen(markers.agents, severalAgents);
  const repository = event.hints.repository ?? markedRepository(markers);
  return {
    ...event,
    hints: {
      ...event.hints,
      ...(agent === undefined ? {} : { agent }),
      ...(repository === undefined ? {} : { repository }),
    },
    meta: agent === undefined ? event.meta : { ...event.meta, explicitAgent: "true" },
  };
};

/** The project's `agent:` label names the agent when nothing closer does. */
const withProjectAgent = (event: SessionStarted, projectLabels: ReadonlyArray<string>): SessionStarted => {
  if (event.hints.agent !== undefined) return event;
  const agents = labelAgents(projectLabels);
  const [agent] = agents;
  if (agent === undefined) return event;
  const named = agents.length > 1 ? `(the project has several agent labels: ${agents.join(", ")})` : agent;
  return { ...event, hints: { ...event.hints, agent: named } };
};

/** A label outranks the first word, which is then part of the text again; an explicit `agent:` outranks a label. */
const withLabelAgent = (event: SessionStarted, labels: ReadonlyArray<string>): SessionStarted => {
  if (event.meta["explicitAgent"] === "true") return event;
  const agents = labelAgents(labels);
  const [agent] = agents;
  if (agent === undefined) return event;
  if (agents.length > 1) return { ...event, hints: { ...event.hints, agent: ambiguousLabels(agents) } };
  const { word, wordOnly } = event.meta;
  const body =
    event.hints.agent === undefined || event.hints.agent === agent || word === undefined
      ? event.task.body
      : wordOnly === undefined
        ? `${word} ${event.task.body}`
        : word;
  return { ...event, task: { ...event.task, body }, hints: { ...event.hints, agent } };
};

/**
 * A `repo:` label applies unless the prompt names the repository: the issue's first, then its
 * project's. Several of them at the level that decides refuse the session.
 */
const withLabelRepository = (
  event: SessionStarted,
  labels: ReadonlyArray<string>,
  projectLabels: ReadonlyArray<string>,
): SessionStarted => {
  if (event.hints.repository !== undefined) return event;
  const own = labelRepositories(labels);
  const [where, repositories] = own.length > 0 ? ["issue", own] as const : ["project", labelRepositories(projectLabels)] as const;
  const [repository] = repositories;
  if (repository === undefined) return event;
  const chosen = repositories.length > 1 ? `(the ${where} has several repo labels: ${repositories.join(", ")})` : repository;
  return { ...event, hints: { ...event.hints, repository: chosen } };
};

const ViewerResult = Schema.Struct({
  viewer: Schema.Struct({ id: Schema.String }),
  organization: Schema.Struct({ id: Schema.String, name: Schema.String }),
});

/** The app's OAuth install, which needs no token of a tenant. */
export const makeLinearInstall = (settings: LinearSettings): Effect.Effect<InstallFlow, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const api = makeApi(yield* HttpClient.HttpClient, settings.apiUrl);
    const clientSecret = () => Redacted.value(settings.clientSecret);

    return {
      authorizeUrl: ({ redirectUri, state }) => {
        const url = new URL(settings.authorizeUrl);
        url.searchParams.set("client_id", settings.clientId);
        url.searchParams.set("redirect_uri", redirectUri);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("scope", OAUTH_SCOPES);
        url.searchParams.set("actor", "app");
        url.searchParams.set("state", state);
        url.searchParams.set("prompt", "consent");
        return url.toString();
      },
      complete: ({ redirectUri, code }) =>
        Effect.gen(function* () {
          const grant = yield* api.token({
            grant_type: "authorization_code",
            code,
            redirect_uri: redirectUri,
            client_id: settings.clientId,
            client_secret: clientSecret(),
          });
          const data = yield* api.graphql(grant.accessToken, VIEWER_QUERY);
          const { organization } = yield* decodeData("viewer", ViewerResult)(data);
          return { tenantId: organization.id, tenantName: organization.name, grant };
        }),
      refresh: (refreshToken) =>
        api
          .token({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: settings.clientId,
            client_secret: clientSecret(),
          })
          .pipe(
            // Keep the old refresh token if Linear does not rotate it.
            Effect.map((grant) => (grant.refreshToken ? grant : { ...grant, refreshToken })),
          ),
    };
  });

export const layerLinear = (
  settings: LinearSettings,
): Layer.Layer<LinearIntegration, never, HttpClient.HttpClient | TenantTokens | TriggerAllowlist> =>
  Layer.effect(
    LinearIntegration,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const tokens = yield* TenantTokens;
      const allowlist = yield* TriggerAllowlist;
      const api = makeApi(client, settings.apiUrl);

      const mutate = (tenantId: string, field: string, query: string, variables: Record<string, unknown>) =>
        Effect.gen(function* () {
          const token = yield* tokens.accessToken(SOURCE, tenantId);
          const data = yield* api.graphql(token, query, variables);
          const result = yield* decodeData(field, MutationResult(field))(data);
          const payload = result[field];
          if (!payload?.success) return yield* fail(`${field}: success=false`);
        });

      const createActivity = (tenantId: string, input: ActivityInput) =>
        mutate(tenantId, "agentActivityCreate", AGENT_ACTIVITY_CREATE, { input });

      /** An earlier attempt got through. */
      const unlessRepeated = <A>(effect: Effect.Effect<A, IntegrationError>): Effect.Effect<void, IntegrationError> =>
        effect.pipe(
          Effect.asVoid,
          Effect.catchIf(
            (error) => error.retryable === false && /already exists|duplicate/i.test(error.message),
            () => Effect.void,
          ),
        );

      const reporter = (context: ReporterContext): Reporter => {
        const post = (content: ActivityContent, extra?: Omit<ActivityInput, "agentSessionId" | "content">) =>
          createActivity(context.tenantId, { agentSessionId: context.externalSessionId, content, ...extra });
        return {
          thought: (text, options) =>
            post({ type: "thought", body: text }, options?.ephemeral ? { ephemeral: true } : undefined),
          action: (action, parameter, result) =>
            post({ type: "action", action, parameter, ...(result !== undefined ? { result } : {}) }),
          response: (markdown) => post({ type: "response", body: markdown }),
          error: (markdown) => post({ type: "error", body: markdown }),
          requestAuth: (prompt) =>
            post(
              { type: "elicitation", body: prompt.body },
              {
                signal: "auth",
                signalMetadata: {
                  url: prompt.url,
                  providerName: prompt.providerName,
                  ...(prompt.userId !== undefined ? { userId: prompt.userId } : {}),
                },
              },
            ),
          addLink: (link) =>
            mutate(context.tenantId, "agentSessionUpdate", AGENT_SESSION_UPDATE, {
              id: context.externalSessionId,
              input: { addedExternalUrls: [{ label: link.label, url: link.url }] },
            }),
        };
      };

      const updateSession = (context: ReporterContext, input: SessionUpdate) =>
        mutate(context.tenantId, "agentSessionUpdate", AGENT_SESSION_UPDATE, { id: context.externalSessionId, input });

      const deliver = (event: SessionEvent, context: ReporterContext): Effect.Effect<void, IntegrationError> =>
        Effect.gen(function* () {
          const update = sessionUpdateOf(event.seq, event.body);
          if (update !== undefined) yield* updateSession(context, update);
          const activity = activityOf(event.body);
          if (activity === undefined) return;
          yield* createActivity(context.tenantId, {
            id: yield* uuidOf(`${event.sessionKey}\n${event.seq}\n${event.at}`),
            agentSessionId: context.externalSessionId,
            ...activity,
          }).pipe(unlessRepeated);
        });

      /**
       * Pick the agent (and repository) from the issue's labels; the repository also from its project's. Without them a labelled issue
       * would run the default agent, so unreadable labels refuse the session
       * unless the prompt itself names the agent.
       */
      const withIssueLabels = (event: SessionStarted): Effect.Effect<SessionStarted> => {
        const issueId = event.meta["issueId"];
        if (!issueId) return Effect.succeed(event);
        return Effect.gen(function* () {
          const token = yield* tokens.accessToken(SOURCE, event.tenantId);
          const data = yield* api.graphql(token, ISSUE_LABELS_QUERY, { id: issueId });
          const { issue } = yield* decodeData("issue labels", IssueLabelsResult)(data);
          const labels = issue.labels.nodes.map((l) => l.name);
          const projectLabels = issue.project?.labels.nodes.map((l) => l.name) ?? [];
          const described = withDescriptionMarkers(event, issue.description, issue.creator?.id);
          return withLabelRepository(withProjectAgent(withLabelAgent(described, labels), projectLabels), labels, projectLabels);
        }).pipe(
          Effect.retry({ schedule: Schedule.exponential("500 millis"), times: 2, while: (error) => error.retryable !== false }),
          Effect.timeout(ISSUE_LABELS_TIMEOUT),
          Effect.catchCause((cause) =>
            Effect.logWarning("could not read the issue's labels", cause).pipe(
              Effect.as(
                event.hints.agent === undefined ? { ...event, hints: { ...event.hints, agent: UNREADABLE_LABELS } } : event,
              ),
            ),
          ),
        );
      };

      const authorOf = (event: InboundEvent) => (event._tag === "SessionStarted" ? event.requester : event.author);

      const permitted = (event: InboundEvent): Effect.Effect<void, TriggerNotAllowed> => {
        const userId = authorOf(event)?.id ?? UNKNOWN_USER;
        return allowlist.check({
          source: SOURCE,
          organizationId: event.tenantId,
          userId,
          isBot: userId === UNKNOWN_USER,
        });
      };

      /** Tells a colleague who tried; says nothing to automations and other workspaces. */
      const refused = (event: InboundEvent, refusal: TriggerNotAllowed): Effect.Effect<void> =>
        Effect.logWarning(`linear ${event._tag} by ${refusal.userId} refused: ${refusal.reason}`).pipe(
          Effect.andThen(
            event._tag === "SessionStarted" && (refusal.reason === "user" || refusal.reason === "not_configured")
              ? createActivity(event.tenantId, {
                  agentSessionId: event.externalSessionId,
                  content: { type: "error", body: REFUSAL_TEXT },
                }).pipe(
                  Effect.timeout(REFUSAL_TIMEOUT),
                  Effect.catchCause((cause) => Effect.logWarning("could not post a refusal", cause)),
                )
              : Effect.void,
          ),
        );

      const allowedOnly = (events: ReadonlyArray<InboundEvent>) =>
        Effect.forEach(events, (event) =>
          permitted(event).pipe(
            Effect.as([event]),
            Effect.catchTag("TriggerNotAllowed", (refusal) => refused(event, refusal).pipe(Effect.as<Array<InboundEvent>>([]))),
          ),
        ).pipe(Effect.map((kept) => kept.flat()));

      return LinearIntegration.of({
        id: SOURCE,
        usage: USAGE,
        decode: (request) =>
          decodeWebhook(Redacted.value(settings.webhookSecret), request).pipe(Effect.flatMap(allowedOnly)),
        deliveryId: (request) => request.headers.get("linear-delivery") ?? undefined,
        enrich: withIssueLabels,
        acknowledge: (event) =>
          // The edge repeats it when the event could not be queued.
          uuidOf(`acknowledge\n${sessionKey(event)}`).pipe(
            Effect.flatMap((id) =>
              createActivity(event.tenantId, {
                id,
                agentSessionId: event.externalSessionId,
                content: { type: "thought", body: ACKNOWLEDGE_TEXT },
              }),
            ),
            unlessRepeated,
            Effect.timeout(ACKNOWLEDGE_TIMEOUT),
            Effect.catchTag("TimeoutError", () =>
              Effect.fail(new IntegrationError({ integration: SOURCE, message: "acknowledge timed out", retryable: true })),
            ),
          ),
        reporter,
        deliver,
      });
    }),
  );
