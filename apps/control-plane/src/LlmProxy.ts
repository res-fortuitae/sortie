/**
 * `/llm/<sessionKey>/v1/*` — Anthropic-compatible proxy.
 *
 * The Claude Agent SDK in the VM runs with `ANTHROPIC_BASE_URL=<this>` and
 * `ANTHROPIC_API_KEY=<session bearer>`. The proxy swaps the bearer for the
 * real model key (requester's own, else the workspace's), refuses once the
 * session's recorded spend reaches its budget, and streams the upstream
 * response (SSE included) back unchanged.
 */
import { SessionKey } from "@sortie/core";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { ProxyGrant, SessionLookup } from "./Rpc.ts";
import type { TenantLookup } from "./Tokens.ts";
import { forward, readBody, requestHeaders, requestUrl } from "./Upstream.ts";

/** Largest request body the proxy buffers (prompt + context). */
export const MAX_LLM_REQUEST_BYTES = 32 * 1024 * 1024;

export interface LlmRoute {
  readonly sessionKey: string;
  /** Upstream path, always starting with `/v1/`. */
  readonly path: string;
}

export const parseLlmRoute = (pathname: string): LlmRoute | undefined => {
  const match = /^\/llm\/([A-Za-z0-9_-]+)(\/v1\/[A-Za-z0-9_\-/.]*)$/.exec(pathname);
  if (!match || !match[1] || !match[2] || match[2].includes("..")) return undefined;
  return { sessionKey: match[1], path: match[2] };
};

/** The session bearer from `x-api-key` or `Authorization: Bearer`. */
export const sessionTokenFrom = (headers: Headers): string | undefined => {
  const apiKey = headers.get("x-api-key")?.trim();
  if (apiKey) return apiKey;
  const auth = headers.get("authorization")?.trim();
  const match = auth ? /^Bearer\s+(.+)$/i.exec(auth) : null;
  return match?.[1]?.trim() || undefined;
};

/** Headers never forwarded upstream. */
const DROPPED = new Set([
  "x-api-key",
  "authorization",
  "host",
  "content-length",
  "connection",
  "accept-encoding",
  "cookie",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
  "cf-connecting-ip",
  "cf-ray",
  "cf-ipcountry",
  "cf-visitor",
]);

/** Rewrite the VM's request headers: strip the bearer, set the real key. */
export const upstreamLlmHeaders = (incoming: Headers, realKey: string): Headers => {
  const out = new Headers();
  incoming.forEach((value, name) => {
    if (!DROPPED.has(name.toLowerCase())) out.set(name, value);
  });
  out.set("x-api-key", realKey);
  if (!out.has("anthropic-version")) out.set("anthropic-version", "2023-06-01");
  return out;
};

export const budgetExceeded = (grant: Pick<ProxyGrant, "costUsd" | "maxBudgetUsd">): boolean =>
  grant.costUsd >= grant.maxBudgetUsd;

/** Anthropic-shaped error body (a 4xx the SDK does not retry). */
export const anthropicError = (status: number, type: string, message: string) =>
  HttpServerResponse.text(JSON.stringify({ type: "error", error: { type, message } }), {
    status,
    contentType: "application/json",
  });

export interface LlmProxyDeps {
  readonly sessions: SessionLookup;
  readonly tenants: TenantLookup;
  readonly http: HttpClient.HttpClient;
  readonly apiUrl: string;
}

export const isLlmPath = (pathname: string): boolean => pathname.startsWith("/llm/");

export const handleLlm = (deps: LlmProxyDeps, request: HttpServerRequest) =>
  Effect.gen(function* () {
    const url = requestUrl(request);
    const route = parseLlmRoute(url.pathname);
    if (!route) return anthropicError(404, "not_found_error", "unknown LLM proxy route");
    const headers = requestHeaders(request);
    const token = sessionTokenFrom(headers);
    if (!token) return anthropicError(401, "authentication_error", "missing session token");
    const grant = yield* deps.sessions(SessionKey.make(route.sessionKey)).authorize(token);
    if (!grant) return anthropicError(401, "authentication_error", "invalid or expired session token");
    if (budgetExceeded(grant)) {
      return anthropicError(
        400,
        "invalid_request_error",
        `session budget of $${grant.maxBudgetUsd.toFixed(2)} is exhausted ($${grant.costUsd.toFixed(2)} spent)`,
      );
    }
    const modelKey = yield* deps.tenants(grant.source, grant.tenantId).resolveModelKey(grant.requesterId);
    if (!modelKey) return anthropicError(401, "authentication_error", "no Anthropic API key is configured");

    const { method } = request;
    if (method !== "GET" && method !== "POST") return anthropicError(405, "invalid_request_error", "method not allowed");
    const body = method === "POST" ? yield* readBody(request, MAX_LLM_REQUEST_BYTES) : undefined;
    return yield* forward(deps.http, {
      method,
      url: `${deps.apiUrl.replace(/\/+$/, "")}${route.path}${url.search}`,
      headers: upstreamLlmHeaders(headers, modelKey.key),
      body,
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError("LLM proxy failed", cause).pipe(
        Effect.as(anthropicError(502, "api_error", "upstream unavailable")),
      ),
    ),
  );
