/**
 * Linear Agents API webhook verification and decoding.
 *
 * - `Linear-Signature`: hex HMAC-SHA256 of the raw body with the webhook secret.
 * - `webhookTimestamp` (ms, `Float!`) in the body must be within 60s of now.
 * - Only `AgentSessionEvent` (`created` / `prompted`) produce events.
 *
 * Every field read here is checked against Linear's published schema
 * (`AgentSessionEventWebhookPayload` and its child payload types) by
 * `test/schema.contract.test.ts`. The webhook issue payload carries no labels;
 * `Linear.ts` fetches them with `ISSUE_LABELS_QUERY`.
 */
import { Crypto, InvalidWebhook } from "@sortie/core";
import type { InboundEvent, InboundRequest, Requester } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const SOURCE = "linear";
export const MAX_SKEW_MS = 60_000;

/** Optional field that may also be sent as `null` (decoding is deliberately lenient). */
const opt = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));

/** `UserChildWebhookPayload`. */
export const LinearUser = Schema.Struct({
  id: Schema.String,
  name: opt(Schema.String),
  email: opt(Schema.String),
  avatarUrl: opt(Schema.String),
  url: opt(Schema.String),
});
export type LinearUser = typeof LinearUser.Type;

/** `IssueWithDescriptionChildWebhookPayload` (no labels: see `ISSUE_LABELS_QUERY`). */
export const LinearIssue = Schema.Struct({
  id: opt(Schema.String),
  identifier: opt(Schema.String),
  title: opt(Schema.String),
  description: opt(Schema.String),
  url: opt(Schema.String),
  /** `TeamChildWebhookPayload`. */
  team: opt(Schema.Struct({ key: opt(Schema.String) })),
});
export type LinearIssue = typeof LinearIssue.Type;

/** `AgentSessionWebhookPayload`. */
export const AgentSession = Schema.Struct({
  id: Schema.String,
  status: opt(Schema.String),
  issueId: opt(Schema.String),
  issue: opt(LinearIssue),
  creator: opt(LinearUser),
  url: opt(Schema.String),
});

/** `AgentActivityWebhookPayload`. */
export const AgentActivity = Schema.Struct({
  id: opt(Schema.String),
  /** `JSONObject`; on a prompted event it is an `AgentActivityPromptContent` (`{ type: "prompt", body }`). */
  content: opt(
    Schema.Struct({
      type: opt(Schema.String),
      body: opt(Schema.String),
    }),
  ),
  /** `String` on the webhook; values are `AgentActivitySignal` (a stop request is `stop`). */
  signal: opt(Schema.String),
  userId: opt(Schema.String),
  user: opt(LinearUser),
});

/** `AgentSessionEventWebhookPayload`. */
export const AgentSessionEvent = Schema.Struct({
  type: Schema.Literal("AgentSessionEvent"),
  action: Schema.String,
  organizationId: Schema.String,
  appUserId: opt(Schema.String),
  oauthClientId: opt(Schema.String),
  webhookId: opt(Schema.String),
  webhookTimestamp: Schema.Number,
  createdAt: opt(Schema.String),
  promptContext: opt(Schema.String),
  guidance: opt(Schema.Unknown),
  previousComments: opt(Schema.Unknown),
  agentSession: AgentSession,
  agentActivity: opt(AgentActivity),
});
export type AgentSessionEvent = typeof AgentSessionEvent.Type;

/** Minimal shape every Linear webhook shares; used before full decoding. */
const Envelope = Schema.Struct({
  type: Schema.String,
  action: opt(Schema.String),
  webhookTimestamp: Schema.Number,
});

const invalid = (reason: string) => new InvalidWebhook({ reason });

const toRequester = (user: LinearUser | null | undefined): Requester => {
  if (!user) return { id: "unknown" };
  return {
    id: user.id,
    ...(user.name ? { name: user.name } : {}),
    ...(user.email ? { email: user.email } : {}),
  };
};

export const toEvents = (event: AgentSessionEvent): ReadonlyArray<InboundEvent> => {
  const ref = {
    source: SOURCE,
    tenantId: event.organizationId,
    externalSessionId: event.agentSession.id,
  };
  const session = event.agentSession;
  if (event.action === "created") {
    const issue = session.issue ?? undefined;
    const team = issue?.team?.key ?? undefined;
    const issueId = session.issueId ?? issue?.id ?? undefined;
    return [
      {
        _tag: "SessionStarted",
        ...ref,
        requester: toRequester(session.creator),
        task: {
          title: issue?.title || "Linear agent session",
          body: event.promptContext ?? issue?.description ?? "",
          ...(issue?.url ? { url: issue.url } : {}),
          ...(issue?.identifier ? { identifier: issue.identifier } : {}),
        },
        hints: team ? { team } : {},
        meta: issueId ? { issueId } : {},
      },
    ];
  }
  if (event.action === "prompted") {
    const activity = event.agentActivity ?? undefined;
    if (activity?.signal === "stop") return [{ _tag: "StopRequested", ...ref }];
    const author = activity?.user
      ? toRequester(activity.user)
      : activity?.userId
        ? { id: activity.userId }
        : toRequester(session.creator);
    return [
      {
        _tag: "UserPrompted",
        ...ref,
        author,
        body: activity?.content?.body ?? "",
      },
    ];
  }
  return [];
};

export const decodeWebhook = (
  webhookSecret: string,
  request: InboundRequest,
): Effect.Effect<ReadonlyArray<InboundEvent>, InvalidWebhook> =>
  Effect.gen(function* () {
    const signature = request.headers.get("linear-signature");
    if (!signature) return yield* invalid("missing Linear-Signature header");
    const ok = yield* Crypto.verifyHmacSha256Hex(webhookSecret, request.body, signature);
    if (!ok) return yield* invalid("bad signature");

    const json = yield* Effect.try({
      try: (): unknown => JSON.parse(request.body),
      catch: () => invalid("body is not valid JSON"),
    });
    const envelope = yield* Schema.decodeUnknownEffect(Envelope)(json).pipe(
      Effect.mapError((e) => invalid(`malformed webhook: ${e.message}`)),
    );
    const now = yield* Clock.currentTimeMillis;
    if (Math.abs(now - envelope.webhookTimestamp) > MAX_SKEW_MS) {
      return yield* invalid("webhookTimestamp outside the allowed window");
    }
    if (envelope.type !== "AgentSessionEvent") return [];
    if (envelope.action !== "created" && envelope.action !== "prompted") return [];

    const event = yield* Schema.decodeUnknownEffect(AgentSessionEvent)(json).pipe(
      Effect.mapError((e) => invalid(`malformed AgentSessionEvent: ${e.message}`)),
    );
    return toEvents(event);
  });
