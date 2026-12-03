/** Queue consumer: one accepted event to its session. A failure is retried by the queue. */
import { Integrations, type QueueMessage, sessionKey, type SessionStarted } from "@sortie/core";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { SessionRpc } from "./Rpc.ts";

const REPORT_TIMEOUT = "10 seconds";

/** A prompt overtook its session's start. */
export class SessionNotStarted extends Data.TaggedError("SessionNotStarted")<{ readonly sessionKey: string }> {}

/** Tell the requester why nothing happened. Best effort: there is no session to keep it. */
const report = (event: SessionStarted, message: string) =>
  Effect.gen(function* () {
    const integrations = yield* Integrations;
    const integration = integrations.get(event.source);
    if (integration === undefined) return;
    yield* integration
      .reporter({
        source: event.source,
        tenantId: event.tenantId,
        externalSessionId: event.externalSessionId,
        meta: event.meta,
      })
      .error(message);
  }).pipe(
    Effect.timeout(REPORT_TIMEOUT),
    Effect.catchCause((cause) => Effect.logWarning(`could not report to ${sessionKey(event)}: ${message}`, cause)),
  );

export const dispatch = (
  sessions: (key: string) => SessionRpc,
  { event, origin }: QueueMessage,
): Effect.Effect<void, SessionNotStarted, Integrations> =>
  Effect.gen(function* () {
    const key = sessionKey(event);
    const session = sessions(key);
    switch (event._tag) {
      case "SessionStarted": {
        const integrations = yield* Integrations;
        // Enrichment (e.g. Linear labels) is off the webhook's deadline. It never fails.
        const enriched = yield* integrations.get(event.source)?.enrich?.(event) ?? Effect.succeed(event);
        const result = yield* session.start(enriched, origin);
        if (result._tag === "Rejected") yield* report(event, result.message);
        return;
      }
      case "UserPrompted": {
        const result = yield* session.prompt(event);
        // A refusal is reported by the session itself.
        if (result._tag === "UnknownSession") return yield* new SessionNotStarted({ sessionKey: key });
        return;
      }
      case "StopRequested":
        yield* session.stop();
        return;
    }
  });
