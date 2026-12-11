/**
 * The two HTTP surfaces, each a plain `Request -> Response` function:
 *
 * - private: loopback only, reached through Tailscale Serve, owner login only. Board's protocol at /api/board and
 *   its inspector at /ui, acting as the verified owner.
 * - public: explicit machine routes only (Sortie callbacks, task-scoped MCP, Slack events). Nothing else exists.
 */
import { InvalidCallback, type HttpKey, verifyCallback } from "@sortie/client";
import type { Board } from "@vercel/board";
import { inspector } from "@vercel/board/inspect";
import * as Effect from "effect/Effect";
import type { BoardConfig } from "./Config.ts";
import { gatePrivate, MOUNT, type OwnerPolicy, UI_BASE } from "./Identity.ts";
import { handleMcp, type McpDeps } from "./Mcp.ts";
import { handleSlack, type SlackDeps } from "./Slack.ts";
import type { Store } from "./Store.ts";

const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const empty = (status: number) => new Response(null, { status, headers: { "cache-control": "no-store" } });

/** The only paths the public Tunnel ingress forwards (see infra/board-ingress). Anything else is a 404 here too. */
export const SORTIE_PATH = "/sortie";
export const MCP_PATH = "/mcp";
export const SLACK_PATH = "/api/board/webhooks/slack";

export interface PublicDeps {
  readonly callbackKey: HttpKey;
  readonly store: Store;
  readonly mcp: McpDeps;
  readonly slack: SlackDeps | null;
  readonly linear?: { readonly handle: (request: Request) => Promise<Response> } | null;
  readonly wake: () => void;
}

/** Sortie's signed event callback: verify, persist, then acknowledge. Events only wake the reconciler. */
const handleCallback = (deps: PublicDeps, request: Request) => Effect.gen(function* () {
  if (request.method !== "POST") return empty(405);
  const body = yield* Effect.promise(() => request.text());
  const url = new URL(request.url);
  const event = yield* verifyCallback([deps.callbackKey], {
    method: request.method,
    target: `${url.pathname}${url.search}`,
    headers: request.headers,
    body,
  });
  const recorded = yield* deps.store.recordCallback(event.sessionId, event.seq, JSON.parse(body));
  if (recorded) deps.wake();
  return empty(204);
}).pipe(
  Effect.catchTag("InvalidCallback", (invalid: InvalidCallback) => Effect.succeed(empty(invalid.status))),
  Effect.catchTag("StoreConflict", (conflict) =>
    // A callback can beat the dispatch's own persistence: ask for redelivery rather than lose it.
    Effect.succeed(empty(conflict.reason === "unknown_session" ? 503 : 409))),
  Effect.catchCause((cause) => Effect.logError("callback failed", cause).pipe(Effect.as(empty(500)))),
);

export const publicHandler = (deps: PublicDeps) => (request: Request): Promise<Response> => {
  const { pathname } = new URL(request.url);
  const run = (effect: Effect.Effect<Response>) => Effect.runPromise(effect);
  switch (pathname) {
    case "/api/board/webhooks/linear": return deps.linear?.handle(request) ?? Promise.resolve(empty(404));
    case SORTIE_PATH: return run(handleCallback(deps, request));
    case MCP_PATH: return run(handleMcp(deps.mcp, request).pipe(Effect.catchCause((cause) => Effect.logError("mcp failed", cause).pipe(Effect.as(empty(500))))));
    case SLACK_PATH:
      return deps.slack === null ? Promise.resolve(empty(404)) : run(handleSlack(deps.slack, request));
    default: return Promise.resolve(empty(404));
  }
};

/**
 * The inspector's client, acting as the verified owner. The embedded page insists on a profile for writes and
 * would otherwise act as the app; this client drops the profile and sends the owner's Tailscale login, so every
 * write is the owner's own and attribution never depends on a name the visitor typed.
 */
export const ownerClient = (team: Board, policy: OwnerPolicy) => {
  const url = `${policy.privateUrl}${MOUNT}`;
  const request = async (path: string, init: { method?: string; body?: Uint8Array<ArrayBuffer>; headers?: Record<string, string>; signal?: AbortSignal } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("host", policy.privateHost);
    headers.set("tailscale-user-login", policy.ownerLogin);
    headers.delete("x-board-profile");
    const response = await team.fetch(new Request(`${url}${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body === undefined ? {} : { body: init.body }),
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    }));
    if ((path === "" || path === "/") && response.ok && (init.method === undefined || init.method === "GET")) {
      const discovery = await response.json() as Record<string, unknown>;
      return Response.json({ ...discovery, name: "Board" }, { status: response.status });
    }
    return response;
  };
  const me = async () => {
    const response = await request("/me");
    if (!response.ok) throw new Error(`board /me answered ${response.status}`);
    return await response.json();
  };
  return { url, request, me };
};

export interface PrivateDeps {
  readonly policy: OwnerPolicy;
  readonly team: Board;
  readonly status: () => { readonly ready: boolean; readonly agentsChecked: boolean; readonly missingAgents: readonly string[]; readonly failedDeliveries?: number };
}

export const privateHandler = (deps: PrivateDeps) => {
  // The inspector only calls `request` and `me` on its client (pinned @vercel/board 0.64.0; covered by a test).
  const ui = inspector({ board: ownerClient(deps.team, deps.policy) as never, basePath: UI_BASE });
  return async (request: Request): Promise<Response> => {
    const gate = gatePrivate(deps.policy, request.headers);
    if (!gate.ok) return empty(gate.status);
    const { pathname } = new URL(request.url);
    if (pathname === MOUNT || pathname.startsWith(`${MOUNT}/`)) return deps.team.fetch(request);
    if (pathname === UI_BASE || pathname.startsWith(`${UI_BASE}/`)) return ui(request);
    if (pathname === "/healthz") return json(200, deps.status());
    if (pathname === "/") return new Response(null, { status: 302, headers: { location: UI_BASE, "cache-control": "no-store" } });
    return empty(404);
  };
};

export type { BoardConfig };
