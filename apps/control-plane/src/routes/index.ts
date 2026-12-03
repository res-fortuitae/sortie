/**
 * The Worker's HTTP surface. To mount another handler (the `/v1` API, the MCP
 * proxy, …), add one entry to `routes` and whatever it needs to
 * `EdgeServices`; the Worker provides them from `layerControlPlane` and
 * `layerEdge`.
 *
 *   POST /hooks/:integration           webhooks → queue
 *   *    /git/:session/:owner/:repo…   git smart-HTTP proxy
 *   *    /llm/:session/v1/…            Anthropic proxy (`api_key` agents)
 *   PUT  /rescue/:session, GET /rescue work that could not be pushed
 *   *    /admin                        the owner's Claude token
 *   *    /settings, /integrations/…, /github/callback
 */
import { type InboundRequest, Integrations, type RescueStore, type Settings } from "@sortie/core";
import { GitHub } from "@sortie/github";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import { handleAdmin, isAdminPath } from "../Admin.ts";
import { handleGit, isGitPath } from "../GitProxy.ts";
import { trimOrigin } from "../Links.ts";
import { handleLlm, isLlmPath } from "../LlmProxy.ts";
import { handlePages, isPagePath } from "../Pages.ts";
import { handleRescue, isRescuePath } from "../Rescue.ts";
import type { SessionRpc } from "../Rpc.ts";
import type { ControlPlaneServices } from "../Services.ts";
import type { TenantLookup } from "../Tokens.ts";
import { requestHeaders, requestUrl } from "../Upstream.ts";
import { handleWebhook, type WebhookSink } from "../Webhooks.ts";

/** The Durable Objects and settings, for handlers. */
export class Edge extends Context.Service<
  Edge,
  {
    readonly settings: Settings;
    readonly sessions: (sessionKey: string) => SessionRpc;
    readonly tenants: TenantLookup;
  }
>()("@sortie/control-plane/Edge") {}

export type EdgeServices = ControlPlaneServices | Edge | RescueStore | WebhookSink;

export interface Route {
  readonly name: string;
  readonly matches: (pathname: string) => boolean;
  readonly handle: Effect.Effect<HttpServerResponse.HttpServerResponse, never, EdgeServices | HttpServerRequest>;
}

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
  { name: "hooks", matches: (path) => HOOK.test(path), handle: hooks },
  {
    name: "git",
    matches: isGitPath,
    handle: Effect.gen(function* () {
      const { sessions, tenants } = yield* Edge;
      return yield* handleGit({ sessions, tenants, github: yield* GitHub }, yield* HttpServerRequest);
    }),
  },
  {
    name: "llm",
    matches: isLlmPath,
    handle: Effect.gen(function* () {
      const { sessions, tenants, settings } = yield* Edge;
      return yield* handleLlm({ sessions, tenants, apiUrl: settings.anthropic.apiUrl }, yield* HttpServerRequest);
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

const notFound = HttpServerResponse.text("not found", { status: 404 });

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
