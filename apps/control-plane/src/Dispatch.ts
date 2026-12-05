/** Queue consumer: one accepted event to its session. A failure is retried by the queue. */
import {
  AgentRegistry,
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

/** Accept an explicit repository answer, never infer one from arbitrary task prose. */
export const repositoryAnswer = (body: string): string | undefined => {
  const match = /^(?:use\s+)?(?:repo:)?(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+)\/?$/i.exec(body.trim());
  if (!match || [match[1], match[2]].some((part) => part === "." || part === "..")) return undefined;
  return `${match[1]}/${match[2]!.replace(/\.git$/, "")}`;
};

const REPOSITORY_QUESTION = "Which repository should I use? Reply in this conversation with `owner/repository` or `repo:owner/repository`. I have kept your task and will wait for your answer before starting a sandbox. This request expires after 24 hours.";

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
    const waiting = yield* pending.find(key);
    const request = Option.isSome(waiting) ? waiting.value.repositoryRequest : undefined;
    const original = request?.event._tag === "SessionStarted" ? request.event : undefined;
    const reply = (start: typeof original, text: string) => {
      return Effect.gen(function* () {
        if (start === undefined) return;
        const app = (yield* Integrations).get(start.source);
        if (app) yield* app.reporter({ ...start, meta: start.meta }).response(text).pipe(
          Effect.timeout(REPORT_TIMEOUT),
          Effect.catch(() => Effect.void),
        );
      });
    };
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
        const existing = yield* session.status();
        const meta = existing?.meta ?? {};
        const enriched = yield* integration?.enrich?.({ ...event, meta: { ...meta, ...event.meta } }) ?? Effect.succeed(event);
        if (existing === null && enriched.hints.repository === undefined && (event.source === "slack" || event.source === "linear")) {
          const registry = yield* Effect.serviceOption(AgentRegistry);
          if (Option.isSome(registry)) {
            const agent = yield* registry.value.get(enriched.hints.agent ?? registry.value.defaultAgent).pipe(Effect.result);
            if (agent._tag === "Failure") {
              yield* pending.clear(key);
              yield* report(integration, enriched, enriched.meta, withUsage(integration, "unknown_agent", agent.failure.message));
              return;
            }
          }
          const saved = original ?? enriched;
          yield* pending.waitForRepository({ event: saved, origin: request?.origin ?? origin });
          yield* reply(saved, REPOSITORY_QUESTION);
          return;
        }
        const result = yield* session.start(enriched, origin);
        yield* pending.clear(key);
        if (result._tag === "Rejected") {
          yield* report(integration, enriched, enriched.meta, withUsage(integration, result.code, result.message));
        }
        return;
      }
      case "UserPrompted": {
        if (original !== undefined) {
          if (event.author.id !== original.requester.id) return;
          // A duplicate start may have left a claim after another delivery created the session.
          if ((yield* session.status()) !== null) {
            yield* pending.clear(key);
            yield* session.prompt(event);
            return;
          }
          if (/^stop[.!]?$/i.test(event.body.trim())) {
            yield* pending.clear(key);
            yield* reply(original, "Cancelled. No repository was checked out and no sandbox was started.");
            return;
          }
          const repository = repositoryAnswer(event.body);
          if (repository === undefined) {
            yield* reply(original, REPOSITORY_QUESTION);
            return;
          }
          const result = yield* session.start({
            ...original,
            hints: { ...original.hints, repository },
            task: { ...original.task, body: `${original.task.body}\n\nThe requester selected repository ${repository} for this task.` },
          }, request!.origin);
          if (result._tag === "Rejected") {
            const integration = (yield* Integrations).get(event.source);
            yield* reply(original, `${withUsage(integration, result.code, result.message)}\n\n${REPOSITORY_QUESTION}`);
          } else {
            yield* pending.clear(key);
          }
          return;
        }
        const result = yield* session.prompt(event);
        // A refusal is reported by the session itself.
        return result._tag === "UnknownSession" ? yield* orphaned : undefined;
      }
      case "StopRequested":
        if (original !== undefined) {
          if (event.author !== undefined && event.author.id !== original.requester.id) return;
          yield* pending.clear(key);
          if ((yield* session.status()) !== null) yield* session.stop(event);
          else yield* reply(original, "Cancelled. No repository was checked out and no sandbox was started.");
          return;
        }
        return (yield* session.stop(event)) === null ? yield* orphaned : undefined;
    }
  });
