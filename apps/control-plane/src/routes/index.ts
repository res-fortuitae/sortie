/**
 * The Worker's HTTP surface. To mount another handler, add one entry to
 * `routes` and whatever it needs to `EdgeServices` (provided by `layerEdge`).
 *
 *   *    /v1/…                         the signed HTTP API
 *   *    /mcp/:session/:server         MCP proxy
 *   POST /hooks/:integration           webhooks → queue
 *   *    /git/:session/:owner/:repo…   git smart-HTTP proxy
 *   *    /llm/:session/v1/…            Anthropic proxy (`api_key` agents)
 *   PUT  /rescue/:session, GET /rescue work that could not be pushed
 *   *    /admin                        the owner's Claude token
 *   *    /settings, /integrations/…, /github/callback
 */
import { Crypto, type InboundRequest, Integrations, type RescueStore, type Settings } from "@sortie/core";
import { GitHub } from "@sortie/github";
import { layerHttpApi } from "@sortie/integration-http";
import { handleMcp, isMcpPath, layerMcpProxy, type McpProxy } from "@sortie/mcp-proxy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { handleAdmin, isAdminPath } from "../Admin.ts";
import { handleGit, isGitPath } from "../GitProxy.ts";
import { trimOrigin } from "../Links.ts";
import { handleLlm, isLlmPath } from "../LlmProxy.ts";
import { handlePages, isPagePath } from "../Pages.ts";
import { handleRescue, isRescuePath } from "../Rescue.ts";
import { layerSessionGateway } from "../HttpGateway.ts";
import { layerMcpAudit, layerMcpAuthorizer } from "../McpSessions.ts";
import type { SessionLookup } from "../Rpc.ts";
import type { ControlPlaneServices } from "../Services.ts";
import type { TenantLookup } from "../Tokens.ts";
import { endingWithScope, requestHeaders, requestUrl } from "../Upstream.ts";
import { handleWebhook, type WebhookSink } from "../Webhooks.ts";

/** The Durable Objects and settings, for handlers. */
export class Edge extends Context.Service<
  Edge,
  {
    readonly settings: Settings;
    readonly sessions: SessionLookup;
    readonly tenants: TenantLookup;
  }
>()("@sortie/control-plane/Edge") {}

/** `/v1`; `null` while no signing key is configured. */
export class PublicApi extends Context.Service<
  PublicApi,
  { readonly handle: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest> | null }
>()("@sortie/control-plane/PublicApi") {}

export type EdgeServices =
  | ControlPlaneServices
  | HttpClient.HttpClient
  | Edge
  | McpProxy
  | PublicApi
  | RescueStore
  | WebhookSink;

const layerPublicApi = Layer.effect(
  PublicApi,
  Effect.gen(function* () {
    const { settings, sessions } = yield* Edge;
    if (Option.isNone(settings.http)) return PublicApi.of({ handle: null });
    const [ownerId = "owner"] = settings.owner.http.userIds;
    const app = yield* HttpRouter.toHttpEffect(
      layerHttpApi({ ...settings.http.value, owner: { id: ownerId } }).pipe(
        Layer.provide(layerSessionGateway(sessions, settings.publicUrl)),
        Layer.provide(HttpServer.layerServices),
      ),
    );
    return PublicApi.of({
      handle: app.pipe(Effect.catch(HttpServerRespondable.toResponse), Effect.scoped),
    });
  }),
);

const layerMcp = Layer.unwrap(
  Effect.gen(function* () {
    const { settings, sessions } = yield* Edge;
    const signingKey = yield* Crypto.deriveKey(Redacted.value(settings.encryptionKey), "mcp-session-id");
    return layerMcpProxy({ signingKey: Redacted.make(signingKey) }).pipe(
      Layer.provide(Layer.mergeAll(layerMcpAuthorizer(sessions), layerMcpAudit(sessions))),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, endingWithScope(yield* HttpClient.HttpClient))),
    );
  }),
);

/** The handlers that are services of their own. */
export const layerEdge: Layer.Layer<PublicApi | McpProxy, never, ControlPlaneServices | HttpClient.HttpClient | Edge> =
  Layer.mergeAll(layerPublicApi, layerMcp);

export interface Route {
  readonly name: string;
  readonly matches: (pathname: string) => boolean;
  readonly handle: Effect.Effect<HttpServerResponse.HttpServerResponse, never, EdgeServices | HttpServerRequest>;
}

const notFound = HttpServerResponse.text("not found", { status: 404 });

const HOOK = /^\/hooks\/([A-Za-z0-9_-]+)$/;

const publicOrigin = Effect.gen(function* () {
  const { settings } = yield* Edge;
  const request = yield* HttpServerRequest;
  return trimOrigin(Option.getOrElse(settings.publicUrl, () => requestUrl(request).origin));
});

const hooks = Effect.gen(function* () {
  const request = yield* HttpServerRequest;
  const url = requestUrl(request);
  const id = HOOK.exec(url.pathname)?.[1] ?? "";
  if (request.method !== "POST") return HttpServerResponse.jsonUnsafe({ error: "method not allowed" }, { status: 405 });
  const inbound: InboundRequest = {
    method: request.method,
    url,
    headers: requestHeaders(request),
    body: yield* request.text.pipe(Effect.orElseSucceed(() => "")),
  };
  return yield* handleWebhook(id, inbound, yield* publicOrigin);
});

export const routes: ReadonlyArray<Route> = [
  {
    name: "health",
    matches: (path) => path === "/health",
    handle: Effect.succeed(HttpServerResponse.text("ok")),
  },
  {
    name: "v1",
    matches: (path) => path === "/v1" || path.startsWith("/v1/"),
    handle: PublicApi.pipe(Effect.flatMap(({ handle }) => handle ?? Effect.succeed(notFound))),
  },
  { name: "mcp", matches: isMcpPath, handle: handleMcp },
  { name: "hooks", matches: (path) => HOOK.test(path), handle: hooks },
  {
    name: "git",
    matches: isGitPath,
    handle: Effect.gen(function* () {
      const { sessions, tenants } = yield* Edge;
      return yield* handleGit(
        { sessions, tenants, github: yield* GitHub, http: yield* HttpClient.HttpClient },
        yield* HttpServerRequest,
      );
    }),
  },
  {
    name: "llm",
    matches: isLlmPath,
    handle: Effect.gen(function* () {
      const { sessions, tenants, settings } = yield* Edge;
      return yield* handleLlm(
        { sessions, tenants, apiUrl: settings.anthropic.apiUrl, http: yield* HttpClient.HttpClient },
        yield* HttpServerRequest,
      );
    }),
  },
  {
    name: "rescue",
    matches: isRescuePath,
    handle: Effect.gen(function* () {
      const { sessions, settings } = yield* Edge;
      return yield* handleRescue({ sessions, encryptionKey: settings.encryptionKey }, yield* HttpServerRequest);
    }),
  },
  {
    name: "admin",
    matches: isAdminPath,
    handle: Effect.gen(function* () {
      const { settings } = yield* Edge;
      return yield* handleAdmin(
        { password: settings.adminPassword, encryptionKey: settings.encryptionKey },
        yield* HttpServerRequest,
      );
    }),
  },
  {
    name: "pages",
    matches: isPagePath,
    handle: Effect.gen(function* () {
      const { sessions, tenants, settings } = yield* Edge;
      return yield* handlePages(
        { settings, tenants, sessions, integrations: yield* Integrations, github: yield* GitHub },
        yield* HttpServerRequest,
      );
    }),
  },
];

/** The first matching route's answer. Never fails. */
export const handleRequest: Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  EdgeServices | HttpServerRequest
> = Effect.gen(function* () {
  const { pathname } = requestUrl(yield* HttpServerRequest);
  const route = routes.find((candidate) => candidate.matches(pathname));
  return route === undefined ? notFound : yield* route.handle;
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logError("request failed", cause).pipe(
      Effect.as(HttpServerResponse.text("internal error", { status: 500 })),
    ),
  ),
);
