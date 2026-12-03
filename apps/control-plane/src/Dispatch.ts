/** Queue consumer: one accepted event to its session. A failure is retried by the queue. */
import {
  type DurableStore,
  type InboundEvent,
  type Integration,
  Integrations,
  type QueueMessage,
  type SessionKey,
  sessionKey,
} from "@sortie/core";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { PendingStarts } from "./PendingStarts.ts";
import { type CallError, Sessions } from "./Rpc.ts";

const REPORT_TIMEOUT = "10 seconds";

/** A message overtook its session's start. */
export class SessionNotStarted extends Data.TaggedError("SessionNotStarted")<{ readonly sessionKey: SessionKey }> {}

export type DispatchError = SessionNotStarted | DurableStore.StoreError | CallError;

/** Tell the requester why nothing happened. Best effort: there is no session to keep it. */
export const report = (
  integration: Integration | undefined,
  event: InboundEvent,
  meta: Readonly<Record<string, string>>,
  message: string,
) =>
  Effect.suspend(() =>
    integration === undefined
      ? Effect.void
      : integration
          .reporter({
            source: event.source,
            tenantId: event.tenantId,
            externalSessionId: event.externalSessionId,
            meta,
          })
          .error(message),
  ).pipe(
    Effect.timeout(REPORT_TIMEOUT),
    Effect.catch((error) => Effect.logWarning(`could not report to ${sessionKey(event)}: ${message}`, error)),
  );

/** How to name an agent belongs to the refusal of one nobody knows. */
const withUsage = (integration: Integration | undefined, code: string, message: string) =>
  code === "unknown_agent" && integration?.usage !== undefined ? `${message}\n\n${integration.usage}` : message;

export const dispatch = ({
  event,
  origin,
}: QueueMessage): Effect.Effect<void, DispatchError, Integrations | PendingStarts | Sessions> =>
  Effect.gen(function* () {
    const key = sessionKey(event);
    const session = (yield* Sessions).get(key);
    const pending = yield* PendingStarts;
    /** Retried while its session may still come to exist; nobody's otherwise. */
    const orphaned = Effect.gen(function* () {
      if (Option.isSome(yield* pending.find(key))) return yield* new SessionNotStarted({ sessionKey: key });
      yield* Effect.logDebug(`${event._tag} for no session (${event.source}) dropped`);
    });
    switch (event._tag) {
      case "SessionStarted": {
        const integration = (yield* Integrations).get(event.source);
        // Off the webhook's deadline; never fails. A session that exists keeps its
        // meta, so what an earlier enrichment made for it is not made again.
        const meta = (yield* session.status())?.meta ?? {};
        const enriched = yield* integration?.enrich?.({ ...event, meta: { ...meta, ...event.meta } }) ?? Effect.succeed(event);
        const result = yield* session.start(enriched, origin);
        yield* pending.clear(key);
        if (result._tag === "Rejected") {
          yield* report(integration, enriched, enriched.meta, withUsage(integration, result.code, result.message));
        }
        return;
      }
      case "UserPrompted": {
        const result = yield* session.prompt(event);
        // A refusal is reported by the session itself.
        return result._tag === "UnknownSession" ? yield* orphaned : undefined;
      }
      case "StopRequested":
        return (yield* session.stop(event)) === null ? yield* orphaned : undefined;
    }
  });
