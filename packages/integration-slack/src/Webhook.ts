/** Slack's signed requests: Events API, slash commands, interactivity. Verification and pure decoding. */
import { Crypto, InvalidWebhook } from "@sortie/core";
import type { InboundRequest } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const SOURCE = "slack";
export const MAX_SKEW_MS = 5 * 60 * 1000;
export const COMMAND = "/agent";
/** Block Kit action ids of the buttons the integration posts. */
export const STOP_ACTION = "sortie_stop";
export const LINK_ACTION = "sortie_link";

/** Every subscribed bot event, with the bot scopes it needs. `manifest.json` is tested against this. */
export const EVENT_SCOPES = {
  app_mention: ["app_mentions:read"],
  "message.channels": ["channels:history"],
  "message.groups": ["groups:history"],
  "message.im": ["im:history"],
  agent_session_stopped: ["chat:write"],
} as const;

const opt = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));

/** `app_mention` and `message`. */
const MessageEvent = Schema.Struct({
  type: Schema.Literals(["app_mention", "message"]),
  channel: Schema.String,
  channel_type: opt(Schema.String),
  user: opt(Schema.String),
  text: opt(Schema.String),
  ts: Schema.String,
  thread_ts: opt(Schema.String),
  subtype: opt(Schema.String),
  hidden: opt(Schema.Boolean),
  bot_id: opt(Schema.String),
  app_id: opt(Schema.String),
  edited: opt(Schema.Unknown),
  /** Set when the sender is from another workspace (Slack Connect). */
  user_team: opt(Schema.String),
  source_team: opt(Schema.String),
});
type MessageEvent = typeof MessageEvent.Type;

const StoppedEvent = Schema.Struct({
  type: Schema.Literal("agent_session_stopped"),
  channel: Schema.String,
  thread_ts: Schema.String,
  user: Schema.String,
  event_ts: opt(Schema.String),
});

const Authorization = Schema.Struct({ user_id: opt(Schema.String), is_bot: opt(Schema.Boolean) });

const Envelope = Schema.Struct({
  type: Schema.Literal("event_callback"),
  team_id: Schema.String,
  event_id: Schema.String,
  authorizations: opt(Schema.Array(Authorization)),
  event: Schema.Struct({ type: Schema.String }),
});

const EventOf = <S extends Schema.Top>(event: S) => Schema.Struct({ event });
const Challenge = Schema.Struct({ type: Schema.Literal("url_verification"), challenge: Schema.String });

const SlashCommand = Schema.Struct({
  command: Schema.String,
  text: Schema.optionalKey(Schema.String),
  team_id: Schema.String,
  channel_id: Schema.String,
  user_id: Schema.String,
  trigger_id: Schema.String,
  response_url: Schema.String,
});

const BlockActions = Schema.Struct({
  type: Schema.Literal("block_actions"),
  trigger_id: Schema.String,
  team: opt(Schema.Struct({ id: Schema.String })),
  user: Schema.Struct({ id: Schema.String, team_id: opt(Schema.String) }),
  actions: Schema.Array(Schema.Struct({ action_id: Schema.String, value: opt(Schema.String), action_ts: opt(Schema.String) })),
});

/** Channel plus thread root: one session. */
export interface Thread {
  readonly channel: string;
  readonly threadTs: string;
}

export const externalSessionId = (thread: Thread): string => `${thread.channel}:${thread.threadTs}`;

export const parseThread = (id: string): Option.Option<Thread> => {
  const match = /^([A-Z0-9]+):(\d+\.\d+)$/.exec(id);
  return match?.[1] && match[2] ? Option.some({ channel: match[1], threadTs: match[2] }) : Option.none();
};

/** Epoch ms of a Slack timestamp (seconds, with a fraction). */
export const epochMs = (ts: string | undefined): number | undefined => {
  const ms = Math.floor(Number(ts ?? "x") * 1000);
  return Number.isSafeInteger(ms) ? ms : undefined;
};

export interface Actor {
  readonly teamId: string;
  readonly userId: string;
}

/** What a verified request asks for, before any lookup. */
export type Incoming =
  | { readonly _tag: "Ignored"; readonly reason: string }
  | { readonly _tag: "Challenge"; readonly challenge: string }
  | { readonly _tag: "SslCheck" }
  | {
      readonly _tag: "Said";
      readonly actor: Actor;
      readonly thread: Thread;
      readonly ts: string;
      /** A reply, as opposed to the root of a new thread. */
      readonly inThread: boolean;
      /** Directed at the app: a DM, or a message that starts with its mention. */
      readonly addressed: boolean;
      /** Slack-escaped, without the leading mention. */
      readonly text: string;
      readonly retry: boolean;
    }
  | {
      readonly _tag: "Stop";
      readonly actor: Actor;
      readonly thread: Thread;
      /** Kept across Slack's retries. */
      readonly id: string;
      /** Slack's timestamp of the request. */
      readonly ts: string | undefined;
    }
  | {
      readonly _tag: "Slash";
      readonly actor: Actor;
      readonly channel: string;
      readonly text: string;
      readonly responseUrl: string;
    };

const ignored = (reason: string): Incoming => ({ _tag: "Ignored", reason });

/** Subtypes that are still a message a human just typed. */
const TYPED: ReadonlySet<string> = new Set(["file_share", "thread_broadcast"]);

const decodeMessage = (
  event: MessageEvent,
  envelope: { readonly teamId: string; readonly botUserId: string | undefined; readonly retry: boolean },
): Incoming => {
  if (event.bot_id || event.app_id || !event.user || event.user === envelope.botUserId) return ignored("not a human");
  if (event.hidden || event.edited || (event.subtype && !TYPED.has(event.subtype))) return ignored("not a new message");
  if ([event.user_team, event.source_team].some((team) => team && team !== envelope.teamId)) {
    return ignored("sender from another workspace");
  }
  const text = event.text ?? "";
  const mention = /^\s*<@([A-Z0-9]+)(?:\|[^>]*)?>[\s:,]*/.exec(text);
  const mentioned =
    mention !== null && (envelope.botUserId === undefined ? event.type === "app_mention" : mention[1] === envelope.botUserId);
  const direct = event.type === "message" && event.channel_type === "im";
  const inThread = Boolean(event.thread_ts) && event.thread_ts !== event.ts;
  // A channel message with a mention also arrives as app_mention; only that one starts sessions.
  const addressed = direct || (mentioned && event.type === "app_mention");
  if (!inThread && !addressed) return ignored("not addressed to the app");
  return {
    _tag: "Said",
    actor: { teamId: envelope.teamId, userId: event.user },
    thread: { channel: event.channel, threadTs: event.thread_ts || event.ts },
    ts: event.ts,
    inThread,
    addressed,
    text: mentioned ? text.slice(mention[0].length) : text,
    retry: envelope.retry,
  };
};

const malformed = (what: string) => () => new InvalidWebhook({ reason: `malformed ${what}`, code: "malformed" });

const parse = <A, I>(what: string, schema: Schema.Codec<A, I>, text: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(Effect.mapError(malformed(what)));

const parseEvent = Effect.fnUntraced(function* (body: string, retry: boolean): Effect.fn.Return<Incoming, InvalidWebhook> {
  const challenge = Schema.decodeUnknownOption(Schema.fromJsonString(Challenge))(body);
  if (Option.isSome(challenge)) return { _tag: "Challenge", challenge: challenge.value.challenge };
  const { type } = yield* parse("event", Schema.Struct({ type: Schema.String }), body);
  if (type !== "event_callback") return ignored(`unhandled request type ${type}`);
  const envelope = yield* parse("event envelope", Envelope, body);
  switch (envelope.event.type) {
    case "app_mention":
    case "message": {
      // Subtypes such as message_changed have their own shape.
      const { event: kind } = yield* parse("message", EventOf(Schema.Struct({ subtype: opt(Schema.String) })), body);
      if (kind.subtype && !TYPED.has(kind.subtype)) return ignored(`message subtype ${kind.subtype}`);
      const { event } = yield* parse("message", EventOf(MessageEvent), body);
      const botUserId = envelope.authorizations?.find((a) => a.is_bot)?.user_id ?? undefined;
      return decodeMessage(event, { teamId: envelope.team_id, botUserId, retry });
    }
    case "agent_session_stopped": {
      const { event } = yield* parse("agent_session_stopped", EventOf(StoppedEvent), body);
      return {
        _tag: "Stop",
        actor: { teamId: envelope.team_id, userId: event.user },
        thread: { channel: event.channel, threadTs: event.thread_ts },
        id: envelope.event_id,
        ts: event.event_ts ?? undefined,
      };
    }
    default:
      return ignored(`unhandled event ${envelope.event.type}`);
  }
});

const parseInteraction = Effect.fnUntraced(function* (payload: string): Effect.fn.Return<Incoming, InvalidWebhook> {
  const { type } = yield* parse("interaction", Schema.Struct({ type: Schema.String }), payload);
  if (type !== "block_actions") return ignored(`unhandled interaction ${type}`);
  const interaction = yield* parse("block_actions", BlockActions, payload);
  const stop = interaction.actions.find((action) => action.action_id === STOP_ACTION);
  const thread = parseThread(stop?.value ?? "");
  if (Option.isNone(thread)) return ignored("a link button");
  const teamId = interaction.team?.id ?? interaction.user.team_id;
  if (!teamId || (interaction.user.team_id && interaction.user.team_id !== teamId)) {
    return ignored("sender from another workspace");
  }
  return {
    _tag: "Stop",
    actor: { teamId, userId: interaction.user.id },
    thread: thread.value,
    id: interaction.trigger_id,
    ts: stop?.action_ts ?? undefined,
  };
});

const parseForm = Effect.fnUntraced(function* (body: string): Effect.fn.Return<Incoming, InvalidWebhook> {
  const form = new URLSearchParams(body);
  const payload = form.get("payload");
  if (payload !== null) return yield* parseInteraction(payload);
  if (form.get("ssl_check") === "1") return { _tag: "SslCheck" };
  const command = yield* Schema.decodeUnknownEffect(SlashCommand)(Object.fromEntries(form)).pipe(
    Effect.mapError(malformed("slash command")),
  );
  if (command.command !== COMMAND) return ignored(`unknown command ${command.command}`);
  return {
    _tag: "Slash",
    actor: { teamId: command.team_id, userId: command.user_id },
    channel: command.channel_id,
    text: command.text ?? "",
    responseUrl: command.response_url,
  };
});

const isForm = (request: InboundRequest) =>
  (request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded");

const verify = Effect.fnUntraced(function* (
  secret: Redacted.Redacted<string>,
  request: InboundRequest,
): Effect.fn.Return<void, InvalidWebhook> {
  const unauthenticated = (reason: string) => new InvalidWebhook({ reason, code: "unauthenticated" });
  const signature = request.headers.get("x-slack-signature");
  const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
  if (!signature?.startsWith("v0=")) return yield* unauthenticated("missing X-Slack-Signature");
  if (!/^\d{1,15}$/.test(timestamp)) return yield* unauthenticated("missing X-Slack-Request-Timestamp");
  const genuine = yield* Crypto.verifyHmacSha256Hex(
    Redacted.value(secret),
    `v0:${timestamp}:${request.body}`,
    signature.slice("v0=".length),
  );
  if (!genuine) return yield* unauthenticated("bad signature");
  const now = yield* Clock.currentTimeMillis;
  if (Math.abs(now - Number(timestamp) * 1000) > MAX_SKEW_MS) {
    return yield* new InvalidWebhook({ reason: "request timestamp outside the allowed window", code: "stale" });
  }
});

/** Verify, then decode. */
export const receive = (
  signingSecret: Redacted.Redacted<string>,
  request: InboundRequest,
): Effect.Effect<Incoming, InvalidWebhook> =>
  verify(signingSecret, request).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        isForm(request)
          ? parseForm(request.body)
          : parseEvent(request.body, request.headers.get("x-slack-retry-num") !== null),
      ),
    ),
  );

const EventId = Schema.fromJsonString(Schema.Struct({ event_id: Schema.String }));
const TriggerId = Schema.fromJsonString(Schema.Struct({ trigger_id: Schema.String }));

/** `event_id` is kept across Slack's retries; commands and interactions are known by their trigger id. */
export const deliveryId = (request: InboundRequest): string | undefined => {
  if (!isForm(request)) {
    return Option.getOrUndefined(Schema.decodeUnknownOption(EventId)(request.body))?.event_id;
  }
  const form = new URLSearchParams(request.body);
  const payload = form.get("payload");
  if (payload === null) return form.get("trigger_id") ?? undefined;
  return Option.getOrUndefined(Schema.decodeUnknownOption(TriggerId)(payload))?.trigger_id;
};
