/** The `/v1` handlers. */
import {
  AgentNotFound,
  ApiCaller,
  CallbackNotAllowed,
  DepthExceeded,
  type CreateSession,
  isTerminalStatus,
  KeyReused,
  McpServerNotAllowed,
  MessageAccepted,
  RequesterNotAllowed,
  RequestInProgress,
  SessionAccepted,
  type SendMessage,
  SERVER_CAPABILITIES,
  SessionId,
  SortieApi,
  toPublicEvent,
} from "@sortie/client";
import {
  type AgentBundle,
  AgentRegistry,
  CredentialVault,
  Crypto,
  IdempotencyStore,
  Ids,
  McpServerRegistry,
  type Requester,
  sessionKey,
  type SessionMcpCredential,
  type SessionStarted,
  TriggerAllowlist,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Etag from "effect/http/Etag";
import type * as FileSystem from "effect/FileSystem";
import type * as HttpPlatform from "effect/http/HttpPlatform";
import type * as HttpRouter from "effect/http/HttpRouter";
import type * as Path from "effect/Path";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import type { HttpSettings } from "./Config.ts";
import { layerAuthorization, layerRequestValidation, storeUnavailable } from "./Authorization.ts";
import { encodeCallback } from "./Callback.ts";
import { SessionGateway } from "./Gateway.ts";
import { checkOutboundUrl } from "./OutboundUrl.ts";

export const SOURCE = "http";
/** Every key speaks for the one owner, so rotating keys never moves a session. */
export const TENANT = "owner";
const DEFAULT_EVENT_LIMIT = 100;

/** What a request is answered for besides the signing keys. */
export interface HttpApiSettings extends HttpSettings {
  /** The requester of a request that names none. */
  readonly owner: Requester;
}

class ApiSettings extends Context.Service<ApiSettings, HttpApiSettings>()("@sortie/integration-http/ApiSettings") {}

const refOf = (sessionId: string) => ({ source: SOURCE, tenantId: TENANT, externalSessionId: sessionId });
const gatewayRef = (sessionId: string) => ({ sessionId, sessionKey: sessionKey(refOf(sessionId)) });

/** Equal requests have equal text, whatever the order of their keys. */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "object" && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );

const hashOf = (value: unknown) => Crypto.sha256Hex(canonicalJson(value));

/** Without the bearers: a retry may carry a newly minted one. */
const requestHash = ({ mcp, ...rest }: CreateSession | SendMessage) =>
  hashOf({ ...rest, mcp: Object.entries(mcp ?? {}).map(([name, { url }]) => [name, url ?? null]).sort() });

const titleOf = (prompt: string): string => {
  const [first = ""] = prompt.trim().split("\n");
  return first.length > 80 ? `${first.slice(0, 79)}…` : first || "Untitled";
};

const toSessionStarted = (payload: CreateSession, sessionId: string, requester: Requester): SessionStarted => ({
  _tag: "SessionStarted",
  ...refOf(sessionId),
  requester,
  task: { title: payload.title ?? titleOf(payload.prompt), body: payload.prompt },
  hints: {
    agent: payload.agent,
    ...(payload.repository === undefined ? {} : { repository: payload.repository }),
    ...(payload.baseBranch === undefined ? {} : { baseBranch: payload.baseBranch }),
    ...(payload.workBranch === undefined ? {} : { workBranch: payload.workBranch }),
    ...(payload.expectedHead === undefined ? {} : { expectedHead: payload.expectedHead }),
    ...(payload.inspectHead === undefined ? {} : { inspectHead: payload.inspectHead }),
  },
  meta: payload.callback === undefined ? {} : encodeCallback(payload.callback),
  ...(payload.metadata === undefined ? {} : { metadata: payload.metadata }),
  depth: payload.depth ?? 0,
});

const replayedHeader = (replayed: boolean) => (replayed ? { "idempotent-replayed": "true" as const } : {});

interface Once<A, E, R> {
  readonly scope: string;
  readonly key: string;
  readonly bodyHash: string;
  readonly result: Schema.ConstraintCodec<A, unknown>;
  readonly work: Effect.Effect<A, E, R>;
}

const makeOnce = (store: IdempotencyStore["Service"]) =>
  /** Runs `work` for the first request with this key; later ones get its recorded answer. */
  <A, E, R>({ scope, key, bodyHash, result, work }: Once<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const claim = yield* store.claim({ scope, key, bodyHash }).pipe(
          Effect.catchTags({
            IdempotencyKeyReused: () =>
              Effect.fail(new KeyReused({ message: "This idempotency key belongs to a different request." })),
            StoreError: (error) => Effect.fail(storeUnavailable(error)),
          }),
        );
        if (claim._tag === "InProgress") {
          return yield* new RequestInProgress({
            message: "The first request with this key is still running.",
            retryAfterSeconds: 2,
          });
        }
        if (claim._tag === "Replay") {
          const value = yield* Schema.decodeUnknownEffect(result)(claim.result).pipe(Effect.orDie);
          return { value, replayed: true };
        }
        const ref = { scope, key, claimId: claim.claimId };
        const value = yield* restore(work).pipe(Effect.onError(() => Effect.ignore(store.release(ref))));
        // Unrecorded, a retry repeats the work, which the session key or message id makes harmless.
        yield* Schema.encodeEffect(result)(value).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
          Effect.orDie,
          Effect.flatMap((json) => store.complete(ref, json)),
          Effect.catchTag("StoreError", () => Effect.logWarning("http: idempotent answer not recorded", { scope })),
        );
        return { value, replayed: false };
      }),
    );

const SessionIdResult = Schema.Struct({ sessionId: SessionId });

const makeChecks = Effect.gen(function* () {
  const settings = yield* ApiSettings;
  const agents = yield* AgentRegistry;
  const servers = yield* McpServerRegistry;
  const allowlist = yield* TriggerAllowlist;

  const refuseServer = (server: string, message: string) => new McpServerNotAllowed({ server, message });

  return {
    requester: (given: Requester | undefined) =>
      Effect.gen(function* () {
        const { keyId } = yield* ApiCaller;
        const requester = given ?? settings.owner;
        yield* allowlist.check({ source: SOURCE, keyId, userId: requester.id }).pipe(
          Effect.mapError(
            () => new RequesterNotAllowed({ requester: requester.id, message: "This requester may not use sortie." }),
          ),
        );
        return requester;
      }),

    agent: (name: string) =>
      agents.get(name).pipe(
        Effect.mapError(({ agent, known, message }) => new AgentNotFound({ agent, known, message })),
      ),

    callback: (callback: CreateSession["callback"]) => {
      if (callback === undefined) return Effect.void;
      const checked = checkOutboundUrl(callback.url, settings.callbackHosts);
      return Result.isSuccess(checked)
        ? Effect.void
        : Effect.fail(
            new CallbackNotAllowed({ reason: checked.failure, message: "The callback URL is not an allowed https host." }),
          );
    },

    depth: (depth = 0) =>
      depth > settings.maxDepth
        ? Effect.fail(
            new DepthExceeded({
              depth,
              maxDepth: settings.maxDepth,
              message: `Sessions may be requested at most ${settings.maxDepth} deep.`,
            }),
          )
        : Effect.void,

    /** Only servers the agent has, whose credential is meant to come with the session. */
    mcp: (bundle: AgentBundle, server: string, credential: SessionMcpCredential) =>
      Effect.gen(function* () {
        if (!Object.hasOwn(bundle.spec.mcp, server)) {
          return yield* refuseServer(server, "The agent does not use this MCP server.");
        }
        const spec = yield* servers
          .get(server)
          .pipe(Effect.mapError(() => refuseServer(server, "Unknown MCP server.")));
        if (spec.auth._tag !== "Session") {
          return yield* refuseServer(server, "This MCP server does not take a session credential.");
        }
        if ((spec.url === undefined) === (credential.url === undefined)) {
          return yield* refuseServer(
            server,
            spec.url === undefined ? "This MCP server needs a url." : "The url of this MCP server is fixed.",
          );
        }
        if (credential.url !== undefined && Result.isFailure(checkOutboundUrl(credential.url, settings.callbackHosts))) {
          return yield* refuseServer(server, "The MCP server url is not an allowed https host.");
        }
      }),
  };
});

const layerSessionHandlers = HttpApiBuilder.group(
  SortieApi,
  "sessions",
  Effect.fnUntraced(function* (handlers) {
    const gateway = yield* SessionGateway;
    const store = yield* IdempotencyStore;
    const vault = yield* CredentialVault;
    const ids = yield* Ids;
    const checks = yield* makeChecks;
    const once = makeOnce(store);

    const create = (payload: CreateSession, sessionId: SessionId) =>
      Effect.gen(function* () {
        const requester = yield* checks.requester(payload.requester);
        const bundle = yield* checks.agent(payload.agent);
        yield* checks.callback(payload.callback);
        yield* checks.depth(payload.depth);
        const credentials = Object.entries(payload.mcp ?? {});
        yield* Effect.forEach(credentials, ([server, credential]) => checks.mcp(bundle, server, credential));
        const key = sessionKey(refOf(sessionId));
        const forget = Effect.ignore(vault.removeSession(key));
        yield* Effect.forEach(credentials, ([server, credential]) => vault.setSessionMcp(key, server, credential)).pipe(
          Effect.mapError(storeUnavailable),
        );
        const status = yield* gateway
          .create({ sessionKey: key, agent: bundle.spec.name, event: toSessionStarted(payload, sessionId, requester) })
          .pipe(
            // Refused: there is no session to end. `Unavailable` may still have started one.
            Effect.tapErrorTag("unknown_agent", () => forget),
            Effect.tapErrorTag("repository_not_allowed", () => forget),
          );
        return { sessionId, status, agent: bundle.spec.name, url: `/v1/sessions/${sessionId}` };
      });

    const message = (sessionId: SessionId, payload: SendMessage, author: Requester) =>
      Effect.gen(function* () {
        const ref = gatewayRef(sessionId);
        const credentials = payload.mcp ?? {};
        if (Object.keys(credentials).length > 0) {
          const { agent } = yield* gateway.status(ref);
          const bundle = yield* checks.agent(agent).pipe(
            Effect.mapError(() => new McpServerNotAllowed({ server: "", message: "The session's agent no longer exists." })),
          );
          yield* Effect.forEach(Object.entries(credentials), ([server, credential]) => checks.mcp(bundle, server, credential));
        }
        return yield* gateway.message({ ...ref, author, text: payload.text, messageId: payload.messageId, credentials });
      });

    return handlers.handleAll({
      create: ({ headers, payload }) =>
        Effect.gen(function* () {
          const key = headers["idempotency-key"];
          const bodyHash = yield* requestHash(payload);
          // Recorded on its own first: a create that died half way is resumed, not repeated.
          const assigned = yield* once({
            scope: "http:session-id",
            key,
            bodyHash,
            result: SessionIdResult,
            work: Effect.map(ids.sessionId, (id) => ({ sessionId: SessionId.make(id) })),
          });
          const { value, replayed } = yield* once({
            scope: "http:create",
            key,
            bodyHash,
            result: SessionAccepted,
            work: create(payload, assigned.value.sessionId),
          });
          return HttpApiSchema.withHeaders({ body: value, headers: replayedHeader(replayed) });
        }),

      message: ({ params, payload }) =>
        Effect.gen(function* () {
          const author = yield* checks.requester(payload.author);
          const { value, replayed } = yield* once({
            scope: `http:message:${params.id}`,
            key: payload.messageId,
            bodyHash: yield* requestHash(payload),
            result: MessageAccepted,
            work: message(params.id, payload, author),
          });
          return HttpApiSchema.withHeaders({ body: value, headers: replayedHeader(replayed) });
        }),

      stop: ({ params }) =>
        gateway.stop(gatewayRef(params.id)).pipe(
          Effect.map((view) =>
            isTerminalStatus(view.status) ? view : { sessionId: view.sessionId, status: "stopping" as const },
          ),
        ),

      get: ({ params }) => gateway.status(gatewayRef(params.id)),

      events: ({ params, query }) =>
        Effect.gen(function* () {
          const page = yield* gateway.events({
            ...gatewayRef(params.id),
            after: query.after ?? 0,
            limit: query.limit ?? DEFAULT_EVENT_LIMIT,
          });
          const events = yield* Effect.forEach(page.events, (event) => toPublicEvent(params.id, event));
          return { ...page, events };
        }),
    });
  }),
);

const layerAgentHandlers = HttpApiBuilder.group(
  SortieApi,
  "agents",
  Effect.fnUntraced(function* (handlers) {
    const agents = yield* AgentRegistry;
    return handlers.handleAll({ list: () => Effect.succeed({ agents: agents.list, capabilities: [...SERVER_CAPABILITIES] }) });
  }),
);

/** Registers `/v1` on the `HttpRouter`. */
export const layerHttpApi = (
  settings: HttpApiSettings,
): Layer.Layer<
  never,
  never,
  | SessionGateway
  | AgentRegistry
  | McpServerRegistry
  | IdempotencyStore
  | CredentialVault
  | Ids
  | TriggerAllowlist
  | HttpRouter.HttpRouter
  | Etag.Generator
  | FileSystem.FileSystem
  | HttpPlatform.HttpPlatform
  | Path.Path
> =>
  HttpApiBuilder.layer(SortieApi).pipe(
    Layer.provide([layerSessionHandlers, layerAgentHandlers]),
    Layer.provide([layerAuthorization(settings.keys), layerRequestValidation, Layer.succeed(ApiSettings, settings)]),
  );
