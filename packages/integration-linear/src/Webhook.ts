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
import { clampEvent } from "@sortie/core/EventLimits";
import type { InboundEvent, InboundRequest, Requester, SessionRef, SessionStarted } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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
});
export type LinearIssue = typeof LinearIssue.Type;

/** `CommentChildWebhookPayload`. */
const LinearComment = Schema.Struct({
  id: opt(Schema.String),
  body: opt(Schema.String),
  userId: opt(Schema.String),
});

/** `AgentSessionWebhookPayload`. */
export const AgentSession = Schema.Struct({
  id: Schema.String,
  status: opt(Schema.String),
  issueId: opt(Schema.String),
  issue: opt(LinearIssue),
  /** The thread's root comment: the mention, when the session started with one. */
  comment: opt(LinearComment),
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
  createdAt: opt(Schema.String),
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

const unauthenticated = (reason: string) => new InvalidWebhook({ reason, code: "unauthenticated" });
const malformed = (reason: string) => new InvalidWebhook({ reason, code: "malformed" });

/** Nobody in particular: an automation, or another agent. */
export const UNKNOWN_USER = "unknown";

const toRequester = (user: LinearUser | null | undefined): Requester => {
  if (!user) return { id: UNKNOWN_USER };
  return {
    id: user.id,
    ...(user.name ? { name: user.name } : {}),
    ...(user.email ? { email: user.email } : {}),
  };
};

/** `@Sortie`, `[@Sortie](…)` or the profile URL Linear writes a mention as. */
const MENTION = /^(?:\[@?[^\]]*\]\([^)]*\)|https:\/\/linear\.app\/\S+\/profiles\/\S+|@[\w.-]+)[\s,:]*/;
const WORD = /^([A-Za-z][\w-]*)[,:]?(?=\s|$)\s*/;

export interface Directive {
  /** The first word after the mention, as an agent name. */
  readonly agent: Option.Option<string>;
  /** That word as written. */
  readonly word: string;
  /** `repo:owner/name` right after the agent. */
  readonly repository: Option.Option<string>;
  /** Everything after the agent and repository. */
  readonly rest: string;
}

const REPOSITORY = /^repo:([\w.-]+\/[\w.-]+)(?=\s|$)\s*/i;

/** `None`: the comment does not start by mentioning anyone. */
export const parseDirective = (comment: string): Option.Option<Directive> => {
  const body = comment.trim();
  const mention = MENTION.exec(body);
  if (mention === null) return Option.none();
  const text = body.slice(mention[0].length).trim();
  const word = WORD.exec(text);
  const afterWord = word === null ? text : text.slice(word[0].length);
  const repository = REPOSITORY.exec(afterWord);
  return Option.some({
    agent: Option.map(Option.fromNullishOr(word?.[1]), (name) => name.toLowerCase()),
    word: word?.[0].trim() ?? "",
    repository: Option.fromNullishOr(repository?.[1]),
    rest: repository === null ? afterWord : afterWord.slice(repository[0].length),
  });
};

/** `agent:<name>` or `repo:owner/name` as a word of their own, anywhere in the text. */
const AGENT_MARKER = /(?:^|\s)agent:([a-z][a-z0-9-]*)(?=$|[\s.,;:!?)])/gi;
const REPOSITORY_MARKER = /(?:^|\s)repo:([\w-][\w.-]*\/[\w.-]*[\w-])(?=$|[\s.,;:!?)])/gi;

export interface Markers {
  /** Distinct agents named, lower case. */
  readonly agents: ReadonlyArray<string>;
  /** Distinct repositories named, as written. */
  readonly repositories: ReadonlyArray<string>;
}

/** What a request names explicitly with `agent:` and `repo:`, wherever in it. */
export const parseMarkers = (text: string): Markers => ({
  agents: [...new Set([...text.matchAll(AGENT_MARKER)].map((match) => match[1]!.toLowerCase()))],
  repositories: [...new Set([...text.matchAll(REPOSITORY_MARKER)].map((match) => match[1]!.replace(/\.git$/i, "")))],
});

/** Several agents named in the request: nobody's, so the session is refused with the names. */
export const severalAgents = (agents: ReadonlyArray<string>) => `(the request names several agents: ${agents.join(", ")})`;
const severalRepositories = (repositories: ReadonlyArray<string>) =>
  `(the request names several repositories: ${repositories.join(", ")})`;

/** One named thing, a refusal naming several, or nothing. */
export const chosen = (names: ReadonlyArray<string>, several: (names: ReadonlyArray<string>) => string): string | undefined =>
  names.length === 0 ? undefined : names.length === 1 ? names[0] : several(names);

/** The repository a request's `repo:` markers name, if any. */
export const markedRepository = (markers: Markers): string | undefined => chosen(markers.repositories, severalRepositories);

const LABEL = /^agent:\s*(\S+)$/i;

/** The agents the issue's `agent:<name>` labels name. */
export const labelAgents = (labels: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...new Set(labels.flatMap((label) => LABEL.exec(label.trim())?.[1]?.toLowerCase() ?? [])),
];

const REPOSITORY_LABEL = /^repo:\s*([\w.-]+\/[\w.-]+)$/i;

/** The repositories the issue's `repo:owner/name` labels name. */
export const labelRepositories = (labels: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...new Set(labels.flatMap((label) => REPOSITORY_LABEL.exec(label.trim())?.[1]?.toLowerCase() ?? [])),
];

/** Ends a context block's title line, whatever the title holds. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Epoch ms of the first that is a date. */
const timeOf = (...dates: ReadonlyArray<string | null | undefined>): number | undefined =>
  dates.map((date) => Date.parse(date ?? "")).find((ms) => !Number.isNaN(ms));

/** When the person did it; a redelivery says the same. */
const askedAt = (event: AgentSessionEvent) =>
  timeOf(event.agentActivity?.createdAt, event.createdAt) ?? Math.floor(event.webhookTimestamp);

/** The instruction of a delegation: it carries no text of its own. */
const delegated = (issue: LinearIssue | undefined): string => {
  return issue?.identifier
    ? `Work on the Linear issue ${issue.identifier}. It is described in the context.`
    : "Work on what the context describes.";
};

const started = (event: AgentSessionEvent, ref: SessionRef): SessionStarted => {
  const session = event.agentSession;
  const issue = session.issue ?? undefined;
  const issueId = session.issueId ?? issue?.id ?? undefined;
  const comment = session.comment ?? undefined;
  // Only what the person who started the session wrote is an instruction.
  const own = session.creator && comment?.userId === session.creator.id ? (comment.body ?? "").trim() : "";
  const directive = parseDirective(own);
  // An explicit `agent:` anywhere outranks the first word, which then stays part of the instruction.
  const markers = parseMarkers(own);
  const marked = chosen(markers.agents, severalAgents);
  const agent = marked === undefined ? Option.flatMap(directive, (value) => value.agent) : Option.some(marked);
  const repository = Option.orElse(Option.flatMap(directive, (value) => value.repository), () =>
    Option.fromNullishOr(markedRepository(markers)),
  );
  const asked = Option.match(directive, {
    onNone: () => own,
    onSome: (value) => (marked === undefined ? value.rest : [value.word, value.rest].filter((part) => part !== "").join(" ")),
  });
  // Anyone who can file an issue writes its title: data, like its description.
  const title = oneLine(issue?.title ?? "");
  const described = event.promptContext ?? issue?.description ?? "";
  const context = [...(title === "" || described.includes(title) ? [] : [`Issue title: ${title}`]), ...(described === "" ? [] : [described])].join("\n\n");
  return {
    _tag: "SessionStarted",
    ...ref,
    requester: toRequester(session.creator),
    task: {
      title: issue?.identifier ? `Linear issue ${issue.identifier}` : "Linear agent session",
      ...(title === "" ? {} : { displayTitle: title }),
      body: asked === "" ? delegated(issue) : asked,
      ...(context === "" ? {} : { context }),
      ...(issue?.url ? { url: issue.url } : {}),
      ...(issue?.identifier ? { identifier: issue.identifier } : {}),
    },
    hints: {
      ...(Option.isSome(agent) ? { agent: agent.value } : {}),
      ...(Option.isSome(repository) ? { repository: repository.value } : {}),
    },
    meta: {
      ...(issueId ? { issueId } : {}),
      // What `enrich` needs if a label names the agent instead.
      ...(Option.isSome(directive) && directive.value.word !== "" && marked === undefined ? { word: directive.value.word } : {}),
      ...(Option.isSome(agent) && asked === "" && marked === undefined ? { wordOnly: "true" } : {}),
      // Named with `agent:`: no label overrides it.
      ...(marked === undefined ? {} : { explicitAgent: "true" }),
      // No instruction of its own: the issue's description may name the agent, if its requester wrote it.
      ...(own === "" ? { delegated: "true" } : {}),
    },
    at: askedAt(event),
  };
};

export const toEvents = (event: AgentSessionEvent): ReadonlyArray<InboundEvent> => {
  const ref = {
    source: SOURCE,
    tenantId: event.organizationId,
    externalSessionId: event.agentSession.id,
  };
  if (event.action === "created") return [started(event, ref)];
  if (event.action === "prompted") {
    const activity = event.agentActivity ?? undefined;
    const author = activity?.user ? toRequester(activity.user) : { id: activity?.userId ?? UNKNOWN_USER };
    if (activity?.signal === "stop") {
      return [
        { _tag: "StopRequested", ...ref, author, ...(activity.id ? { messageId: activity.id } : {}), at: askedAt(event) },
      ];
    }
    // Our own activity, echoed.
    if (author.id === event.appUserId) return [];
    return [
      {
        _tag: "UserPrompted",
        ...ref,
        author,
        body: activity?.content?.body ?? "",
        ...(activity?.id ? { messageId: activity.id } : {}),
        at: askedAt(event),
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
    if (webhookSecret === "") return yield* unauthenticated("no webhook secret is configured");
    const signature = request.headers.get("linear-signature");
    if (!signature) return yield* unauthenticated("missing Linear-Signature header");
    const ok = yield* Crypto.verifyHmacSha256Hex(webhookSecret, request.body, signature);
    if (!ok) return yield* unauthenticated("bad signature");

    const envelope = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Envelope))(request.body).pipe(
      Effect.mapError((e) => malformed(`malformed webhook: ${e.message}`)),
    );
    const now = yield* Clock.currentTimeMillis;
    if (Math.abs(now - envelope.webhookTimestamp) > MAX_SKEW_MS) {
      return yield* new InvalidWebhook({ reason: "webhookTimestamp outside the allowed window", code: "stale" });
    }
    if (envelope.type !== "AgentSessionEvent") return [];
    if (envelope.action !== "created" && envelope.action !== "prompted") return [];

    const event = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AgentSessionEvent))(request.body).pipe(
      Effect.mapError((e) => malformed(`malformed AgentSessionEvent: ${e.message}`)),
    );
    return toEvents(event).map(clampEvent);
  });
