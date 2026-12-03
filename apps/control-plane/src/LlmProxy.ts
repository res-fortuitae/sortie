/**
 * `/llm/<sessionKey>/v1/messages` (and `/count_tokens`): Anthropic, for
 * `api_key` agents only.
 *
 * The Claude Agent SDK in the VM runs with `ANTHROPIC_BASE_URL=<this>` and
 * `ANTHROPIC_API_KEY=<session bearer>`. The proxy swaps the bearer for the
 * real model key (requester's own, else the workspace's), refuses once the
 * session spent its budget, meters the answer and streams it back unchanged.
 */
import { SessionKey } from "@sortie/core";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AnthropicApi } from "./Config.ts";
import { costOf, LlmUsage, metered } from "./LlmUsage.ts";
import { type ProxyGrant, Sessions, Tenants } from "./Rpc.ts";
import { forward, readBody, requestHeaders, requestUrl } from "./Upstream.ts";

/** Largest request body the proxy buffers (prompt + context). */
const MAX_LLM_REQUEST_BYTES = 32 * 1024 * 1024;

export interface LlmRoute {
  readonly sessionKey: SessionKey;
  readonly path: "/v1/messages" | "/v1/messages/count_tokens";
}

/** Nothing else: files and batches belong to the whole workspace of the key. */
export const parseLlmRoute = (pathname: string): LlmRoute | undefined => {
  const [, key, path] = /^\/llm\/([A-Za-z0-9_-]+)(\/v1\/messages(?:\/count_tokens)?)$/.exec(pathname) ?? [];
  return key !== undefined && (path === "/v1/messages" || path === "/v1/messages/count_tokens")
    ? { sessionKey: SessionKey.make(key), path }
    : undefined;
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

/** `metered`: what the proxy itself saw this session spend. */
export const budgetExceeded = (grant: Pick<ProxyGrant, "costUsd" | "maxBudgetUsd">, metered: number): boolean =>
  Math.max(grant.costUsd, metered) >= grant.maxBudgetUsd;

/** Anthropic-shaped error body (a 4xx the SDK does not retry). */
const anthropicError = (status: number, type: string, message: string) =>
  HttpServerResponse.text(JSON.stringify({ type: "error", error: { type, message } }), {
    status,
    contentType: "application/json",
  });

const decodeModel = Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ model: Schema.String })));

export const isLlmPath = (pathname: string): boolean => pathname.startsWith("/llm/");

const unavailable = anthropicError(502, "api_error", "upstream unavailable");

export const handleLlm = (request: HttpServerRequest) =>
  Effect.gen(function* () {
    const sessions = yield* Sessions;
    const tenants = yield* Tenants;
    const usage = yield* LlmUsage;
    const { url: apiUrl } = yield* AnthropicApi;
    const url = requestUrl(request);
    const route = parseLlmRoute(url.pathname);
    if (!route) return anthropicError(404, "not_found_error", "unknown LLM proxy route");
    if (request.method !== "POST") return anthropicError(405, "invalid_request_error", "method not allowed");
    const headers = requestHeaders(request);
    const token = sessionTokenFrom(headers);
    if (!token) return anthropicError(401, "authentication_error", "missing session token");
    const grant = yield* sessions.get(route.sessionKey).authorize(token);
    if (!grant) return anthropicError(401, "authentication_error", "invalid or expired session token");
    if (grant.auth !== "api_key") return anthropicError(403, "permission_error", "this session does not use an API key");
    const spent = yield* usage.spent(route.sessionKey);
    if (budgetExceeded(grant, spent)) {
      return anthropicError(
        400,
        "invalid_request_error",
        `session budget of $${grant.maxBudgetUsd.toFixed(2)} is exhausted ($${Math.max(spent, grant.costUsd).toFixed(2)} spent)`,
      );
    }
    const modelKey = yield* tenants.get(grant.source, grant.tenantId).resolveModelKey(grant.requesterId);
    if (!modelKey) return anthropicError(401, "authentication_error", "no Anthropic API key is configured");

    const body = yield* readBody(request, MAX_LLM_REQUEST_BYTES);
    const model = Option.match(decodeModel(new TextDecoder().decode(body)), { onNone: () => "", onSome: (b) => b.model });
    return yield* forward(
      {
        method: "POST",
        url: `${apiUrl.replace(/\/+$/, "")}${route.path}${url.search}`,
        headers: upstreamLlmHeaders(headers, modelKey.key),
        body,
      },
      route.path === "/v1/messages"
        ? (answer) =>
            metered(answer, (spent) =>
              usage
                .add(route.sessionKey, costOf(spent.model === undefined ? [model] : [model, spent.model], spent.usage))
                .pipe(Effect.catch((error) => Effect.logError(`llm usage of ${route.sessionKey} was not recorded`, error))),
            )
        : undefined,
    );
  }).pipe(
    Effect.catchTags({
      BodyTooLarge: () => Effect.succeed(anthropicError(413, "request_too_large", "request body too large")),
      BodyUnreadable: () => Effect.succeed(anthropicError(400, "invalid_request_error", "the request body broke off")),
    }),
    Effect.catch((error) => Effect.logError("LLM proxy failed", error).pipe(Effect.as(unavailable))),
  );
