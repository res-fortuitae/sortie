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
 *   *    /admin                        the owner's Claude token and its cooldown
 *   *    /settings, /integrations/…, /github/callback
 */
import { type AgentRegistry, Crypto, type InboundRequest, type McpServerRegistry, type RescueStore } from "@sortie/core";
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
import type { BoatKey } from "../BoatKey.ts";
import { EncryptionKey, HttpApiConfig, PublicOrigin } from "../Config.ts";
import { handleGitHubMcp, isGitHubMcpPath } from "../GitHubMcp.ts";
import { handleGit, isGitPath } from "../GitProxy.ts";
import { handleLlm, isLlmPath } from "../LlmProxy.ts";
import { handlePages, isPagePath } from "../Pages.ts";
import { handleRescue, isRescuePath } from "../Rescue.ts";
import { layerSessionGateway } from "../HttpGateway.ts";
import { layerMcpAudit, layerMcpAuthorizer } from "../McpSessions.ts";
import type { Sessions, Tenants } from "../Rpc.ts";
import type { ControlPlaneServices } from "../Services.ts";
import { endingWithScope, readText, requestHeaders, requestUrl } from "../Upstream.ts";
import { handleWebhook, type WebhookSink } from "../Webhooks.ts";

/** `/v1`; `null` while no signing key is configured. */
export class PublicApi extends Context.Service<
  PublicApi,
  { readonly handle: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest> | null }
>()("@sortie/control-plane/PublicApi") {}

export type EdgeServices =
  | AgentRegistry
  | BoatKey
  | ControlPlaneServices
  | HttpClient.HttpClient
  | McpProxy
  | McpServerRegistry
  | PublicApi
  | RescueStore
  | Sessions
  | Tenants
  | WebhookSink;

const layerPublicApi = Layer.effect(
  PublicApi,
  Effect.gen(function* () {
    const { settings, ownerId } = yield* HttpApiConfig;
    if (Option.isNone(settings)) return PublicApi.of({ handle: null });
    const app = yield* HttpRouter.toHttpEffect(
      layerHttpApi({ ...settings.value, owner: { id: ownerId } }).pipe(
        Layer.provide(layerSessionGateway),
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
    const { key } = yield* EncryptionKey;
    const signingKey = yield* Crypto.deriveKey(Redacted.value(key), "mcp-session-id");
    return layerMcpProxy({ signingKey: Redacted.make(signingKey) }).pipe(
      Layer.provide(Layer.mergeAll(layerMcpAuthorizer, layerMcpAudit)),
      Layer.provide(Layer.effect(HttpClient.HttpClient, Effect.map(HttpClient.HttpClient, endingWithScope))),
    );
  }),
);

/** The handlers that are services of their own. */
export const layerEdge: Layer.Layer<
  PublicApi | McpProxy,
  never,
  AgentRegistry | ControlPlaneServices | HttpClient.HttpClient | McpServerRegistry | Sessions
> = Layer.mergeAll(layerPublicApi, layerMcp);

/** Larger webhooks than any app sends for the events asked of it are refused unread. */
export const MAX_HOOK_BYTES = 1024 * 1024;

export interface Route {
  readonly name: string;
  readonly matches: (pathname: string) => boolean;
  readonly handle: Effect.Effect<HttpServerResponse.HttpServerResponse, never, EdgeServices | HttpServerRequest>;
}

const notFound = HttpServerResponse.text("not found", { status: 404 });

const HOOK = /^\/hooks\/([A-Za-z0-9_-]+)$/;

export const hooks = Effect.gen(function* () {
  const request = yield* HttpServerRequest;
  const url = requestUrl(request);
  const id = HOOK.exec(url.pathname)?.[1] ?? "";
  if (request.method !== "POST") return HttpServerResponse.jsonUnsafe({ error: "method not allowed" }, { status: 405 });
  const inbound: InboundRequest = {
    method: request.method,
    url,
    headers: requestHeaders(request),
    body: yield* readText(request, MAX_HOOK_BYTES),
  };
  return yield* handleWebhook(id, inbound, (yield* PublicOrigin).resolve(url.origin));
}).pipe(
  Effect.catchTags({
    BodyTooLarge: () => Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "too large" }, { status: 413 })),
    BodyUnreadable: () => Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "the body broke off" }, { status: 400 })),
  }),
);

/** A handler of the request being handled. */
const given = <A, E, R>(handle: (request: HttpServerRequest) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(HttpServerRequest, handle);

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
  { name: "github-mcp", matches: isGitHubMcpPath, handle: given(handleGitHubMcp) },
  { name: "mcp", matches: isMcpPath, handle: handleMcp },
  { name: "hooks", matches: (path) => HOOK.test(path), handle: hooks },
  { name: "git", matches: isGitPath, handle: given(handleGit) },
  { name: "llm", matches: isLlmPath, handle: given(handleLlm) },
  { name: "rescue", matches: isRescuePath, handle: given(handleRescue) },
  { name: "admin", matches: isAdminPath, handle: given(handleAdmin) },
  { name: "pages", matches: isPagePath, handle: given(handlePages) },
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
