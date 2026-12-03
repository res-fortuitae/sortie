/** The public form of a session's events: the callback body and `GET …/events`. */
import { SESSION_EVENT_TYPE, type SessionEvent, SessionEventBody, type SessionEventType } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

const envelope = <const Type extends SessionEventType, Data extends Schema.Struct.Fields>(type: Type, data: Data) =>
  Schema.Struct({
    sessionId: Schema.String,
    /** Orders and dedupes; with an `events` filter some are skipped. */
    seq: Schema.Int,
    at: Schema.DateTimeUtcFromString,
    type: Schema.Literal(type),
    metadata: Schema.Record(Schema.String, Schema.String),
    data: Schema.Struct(data),
  });

const body = SessionEventBody.cases;

export const PublicEvent = Schema.Union([
  envelope("thought", Struct.omit(body.Thought.fields, ["_tag"])),
  envelope("action", Struct.omit(body.Action.fields, ["_tag"])),
  envelope("message", Struct.omit(body.Message.fields, ["_tag"])),
  envelope("mcp_call", Struct.omit(body.McpCall.fields, ["_tag"])),
  envelope("warning", Struct.omit(body.Warning.fields, ["_tag"])),
  envelope("link", Struct.omit(body.Link.fields, ["_tag"])),
  envelope("auth_required", Struct.omit(body.AuthRequired.fields, ["_tag"])),
  envelope("rate_limited", Struct.omit(body.RateLimited.fields, ["_tag"])),
  envelope("turn_completed", Struct.omit(body.TurnCompleted.fields, ["_tag"])),
  envelope("session.completed", Struct.omit(body.Completed.fields, ["_tag"])),
  envelope("session.failed", Struct.omit(body.Failed.fields, ["_tag"])),
  envelope("session.stopped", Struct.omit(body.Stopped.fields, ["_tag"])),
]);
export type PublicEvent = typeof PublicEvent.Type;

export const PublicEventJson = Schema.fromJsonString(PublicEvent);

/** The public envelope is derived from the same schemas, so this cannot fail. */
export const toPublicEvent = (sessionId: string, event: SessionEvent): Effect.Effect<PublicEvent> => {
  const { _tag, ...data } = event.body;
  return Schema.decodeUnknownEffect(PublicEvent)({
    sessionId,
    seq: event.seq,
    at: new Date(event.at).toISOString(),
    type: SESSION_EVENT_TYPE[_tag],
    metadata: event.metadata,
    data,
  }).pipe(Effect.orDie);
};
