/** `/v1` over the sessions' Durable Objects. */
import {
  AgentNotFound,
  RepositoryNotAllowed,
  SessionId,
  SessionNotFound,
  type SessionStatus,
  type SessionView,
  Unavailable,
} from "@sortie/client";
import { AgentRegistry, SessionMcpCredential } from "@sortie/core";
import { type GatewaySession, SessionGateway, SOURCE, TENANT } from "@sortie/integration-http";
import type { SessionView as EngineView } from "@sortie/session";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PublicOrigin } from "./Config.ts";
import { type CallError, Sessions } from "./Rpc.ts";
import { requestUrl } from "./Upstream.ts";

const unavailable = new Unavailable({ message: "The session could not be reached.", retryAfterSeconds: 5 });

const call = <A>(operation: string, effect: Effect.Effect<A, CallError>): Effect.Effect<A, Unavailable> =>
  effect.pipe(
    Effect.catch((error) =>
      Effect.logError(`v1: ${operation} failed (${error._tag})`).pipe(Effect.andThen(Effect.fail(unavailable))),
    ),
  );

const toStatus = ({ status, lingering }: Pick<EngineView, "status" | "lingering">): SessionStatus => {
  switch (status) {
    case "provisioning":
      return "starting";
    case "running":
      return lingering ? "waiting" : "running";
    default:
      return status;
  }
};

const toView = (view: EngineView): SessionView => ({
  sessionId: SessionId.make(view.externalSessionId),
  agent: view.agent,
  status: toStatus(view),
  repo: view.repo,
  branch: view.branch,
  pullRequest: view.pullRequest,
  cost: view.cost,
  startedAt: DateTime.makeUnsafe(view.startedAt ?? view.createdAt),
  updatedAt: DateTime.makeUnsafe(view.updatedAt),
  lastEventSeq: view.lastEventSeq,
  callbackFailed: view.undelivered > 0 || view.receiverGone,
  metadata: view.metadata,
  handoff: view.handoff,
  error: view.error,
  heartbeatAt: view.heartbeatAt ?? null,
  activity: view.activity ?? null,
  models: view.models ?? null,
  turnModels: view.turnModels ?? null,
  inspected: view.inspected ?? null,
  waiting: view.waiting ?? null,
});

const encodeCredentials = Schema.encodeEffect(Schema.Record(Schema.String, SessionMcpCredential));

export const layerSessionGateway: Layer.Layer<SessionGateway, never, AgentRegistry | PublicOrigin | Sessions> =
  Layer.effect(
    SessionGateway,
    Effect.gen(function* () {
      const agents = yield* AgentRegistry;
      const sessions = yield* Sessions;
      const publicOrigin = yield* PublicOrigin;

      /** Where the request arrived; a gateway call is always made while one is handled. */
      const origin = Effect.serviceOption(HttpServerRequest).pipe(
        Effect.map((request) =>
          publicOrigin.resolve(Option.match(request, { onNone: () => "", onSome: (r) => requestUrl(r).origin })),
        ),
      );

      const found = <A>(sessionId: string, value: A | null): Effect.Effect<A, SessionNotFound> =>
        value === null ? Effect.fail(new SessionNotFound({ sessionId, message: "No such session." })) : Effect.succeed(value);

      const view = (operation: string, { sessionId }: GatewaySession, effect: Effect.Effect<EngineView | null, CallError>) =>
        call(operation, effect).pipe(
          Effect.flatMap((value) => found(sessionId, value)),
          Effect.map(toView),
        );

      return SessionGateway.of({
        create: ({ sessionKey, agent, event }) =>
          Effect.gen(function* () {
            const result = yield* call("create", sessions.get(sessionKey).start(event, yield* origin));
            if (result._tag === "Accepted") return toStatus(result.session);
            switch (result.code) {
              case "repository_not_allowed":
                return yield* new RepositoryNotAllowed({
                  message: result.message,
                  repository: event.hints.repository ?? event.hints.baseBranch ?? "",
                });
              case "unknown_agent":
                return yield* new AgentNotFound({ agent, known: agents.list.map(({ name }) => name), message: result.message });
              default:
                yield* Effect.logError(`v1: create refused: ${result.code}: ${result.message}`);
                return yield* unavailable;
            }
          }),
        message: ({ sessionKey, sessionId, author, text, messageId, credentials }) =>
          Effect.gen(function* () {
            const encoded = yield* Effect.orDie(encodeCredentials(credentials));
            const result = yield* call(
              "message",
              sessions.get(sessionKey).prompt(
                {
                  _tag: "UserPrompted",
                  source: SOURCE,
                  tenantId: TENANT,
                  externalSessionId: sessionId,
                  author,
                  body: text,
                  messageId,
                },
                encoded,
              ),
            );
            if (result._tag === "Accepted") return { status: toStatus(result.session) };
            if (result._tag === "Rejected" && result.reason === "repository_not_allowed") {
              return yield* new RepositoryNotAllowed({ message: result.message, repository: "" });
            }
            if (result._tag === "Rejected") return yield* unavailable;
            return yield* new SessionNotFound({ sessionId, message: "No such session." });
          }),
        stop: (request) => view("stop", request, sessions.get(request.sessionKey).stop()),
        status: (request) => view("status", request, sessions.get(request.sessionKey).status()),
        events: ({ sessionKey, sessionId, after, limit }) =>
          call("events", sessions.get(sessionKey).events(after, limit)).pipe(Effect.flatMap((page) => found(sessionId, page))),
      });
    }),
  );
