/** The part of Sortie's `/v1` the bridge uses, with failures classified for retry decisions. */
import type { CreateSession, EventsPage, SendMessage, SessionView, SortieClient } from "@sortie/client";
import { SessionId } from "@sortie/client";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class SortieFailure extends Schema.TaggedError<SortieFailure>()("SortieFailure", {
  /** retryable: try later with the same key. permanent: the request will not succeed as sent. missing: no such session. */
  kind: Schema.Literals(["retryable", "permanent", "missing"]),
  /** The wire code or transport class, never a message body. */
  code: Schema.String,
}) {}

export interface SortiePort {
  readonly create: (idempotencyKey: string, payload: CreateSession) => Effect.Effect<{ readonly sessionId: string; readonly replayed: boolean }, SortieFailure>;
  readonly message: (sessionId: string, payload: SendMessage) => Effect.Effect<void, SortieFailure>;
  readonly stop: (sessionId: string) => Effect.Effect<void, SortieFailure>;
  readonly get: (sessionId: string) => Effect.Effect<SessionView, SortieFailure>;
  readonly events: (sessionId: string, after: number) => Effect.Effect<EventsPage, SortieFailure>;
  readonly agents: Effect.Effect<readonly string[], SortieFailure>;
  /** Protocol capabilities the server advertises (`work_target`, `models`, `activity`); none from older servers. */
  readonly capabilities?: Effect.Effect<readonly string[], SortieFailure>;
}

const PERMANENT = new Set([
  "requester_not_allowed", "unknown_agent", "repository_not_allowed", "callback_host_not_allowed",
  "mcp_server_not_allowed", "depth_exceeded", "idempotency_key_reused", "malformed_request", "payload_too_large",
]);

export const classify = (error: unknown): SortieFailure => {
  const tag = typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "unknown";
  if (tag === "session_not_found") return new SortieFailure({ kind: "missing", code: tag });
  if (PERMANENT.has(tag)) return new SortieFailure({ kind: "permanent", code: tag });
  // unauthenticated is usually key or clock configuration: retry slowly rather than fail work forever.
  return new SortieFailure({ kind: "retryable", code: /^[\w.-]{1,64}$/.test(tag) ? tag : "unknown" });
};

const id = (sessionId: string) => Effect.try({
  try: () => SessionId.make(sessionId),
  catch: () => new SortieFailure({ kind: "missing", code: "invalid_session_id" }),
});

export const fromClient = (client: SortieClient["Service"]): SortiePort => ({
  create: (key, payload) => client.create(key, payload).pipe(
    Effect.map(({ sessionId, replayed }) => ({ sessionId, replayed })),
    Effect.mapError(classify),
  ),
  message: (sessionId, payload) => id(sessionId).pipe(
    Effect.flatMap((session) => client.message(session, payload)),
    Effect.asVoid,
    Effect.mapError(classify),
  ),
  stop: (sessionId) => id(sessionId).pipe(Effect.flatMap((session) => client.stop(session)), Effect.asVoid, Effect.mapError(classify)),
  get: (sessionId) => id(sessionId).pipe(Effect.flatMap((session) => client.get(session)), Effect.mapError(classify)),
  events: (sessionId, after) => id(sessionId).pipe(
    Effect.flatMap((session) => client.events(session, { after, limit: 500 })),
    Effect.mapError(classify),
  ),
  agents: client.agents.pipe(Effect.map((agents) => agents.map(({ name }) => name)), Effect.mapError(classify)),
  capabilities: client.capabilities.pipe(Effect.mapError(classify)),
});
