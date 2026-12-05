/**
 * `/mcp/<sessionKey>/<server>`: streamable HTTP to one upstream MCP server.
 * The VM holds only its session bearer; the upstream credential is added here
 * and never comes back.
 */
import {
  CredentialVault,
  McpServerName,
  McpServerRegistry,
  SessionKey,
  type McpServerSpec,
  type SessionMcpCredential,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as ServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { McpAudit, McpSessionAuthorizer, type McpAuthorizerUnavailable, type McpGrant, type McpSessionRefused } from "./Authorizer.ts";
import * as Errors from "./Errors.ts";
import * as Policy from "./Policy.ts";
import { scrub } from "./Scrub.ts";
import * as SessionBinding from "./SessionBinding.ts";
import * as Sse from "./Sse.ts";

export interface McpProxyOptions {
  /** Signs the `Mcp-Session-Id`s handed to VMs. */
  readonly signingKey: Redacted.Redacted<string>;
  readonly maxRequestBytes?: number;
  /** One JSON answer or SSE frame, when it has to be read to be filtered. */
  readonly maxMessageBytes?: number;
  /** POST and DELETE: longest silence of the upstream; also how long the VM may take to send its body. */
  readonly idleTimeout?: Duration.Input;
}

type ProxyError =
  | InstanceType<(typeof Errors)[keyof typeof Errors]>
  | McpSessionRefused
  | McpAuthorizerUnavailable;

export class McpProxy extends Context.Service<
  McpProxy,
  {
    /** Never fails: every refusal is a response without credentials or upstream text. */
    readonly handle: (request: HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  }
>()("@sortie/mcp-proxy/McpProxy") {}

/** The HTTP handler, for a router or a Worker's `fetch`. */
export const handleMcp: Effect.Effect<HttpServerResponse.HttpServerResponse, never, McpProxy | HttpServerRequest> =
  Effect.gen(function* () {
    const proxy = yield* McpProxy;
    return yield* proxy.handle(yield* HttpServerRequest);
  });

export const isMcpPath = (pathname: string): boolean => pathname.startsWith("/mcp/");

const ROUTE = /^\/mcp\/([A-Za-z0-9_-]{1,512})\/([a-z][a-z0-9-]{0,31})$/;
const decodeSessionKey = Schema.decodeUnknownOption(SessionKey);
const decodeServer = Schema.decodeUnknownOption(McpServerName);

export interface McpRoute {
  readonly sessionKey: SessionKey;
  readonly server: McpServerName;
}

const parseMcpRoute = (pathname: string): Option.Option<McpRoute> => {
  const [, key, name] = ROUTE.exec(pathname) ?? [];
  return Option.all({ sessionKey: decodeSessionKey(key), server: decodeServer(name) });
};

type Method = "POST" | "GET" | "DELETE";
const isMethod = (method: string): method is Method => method === "POST" || method === "GET" || method === "DELETE";

const BEARER = /^Bearer +([\x21-\x7e]+)$/i;
/** Header-safe, so a transport never has to reject (and quote) it. */
const CREDENTIAL = /^[\x21-\x7e]+$/;
const VISIBLE = /^[\x20-\x7e]{1,1024}$/;
const PROTOCOL_VERSION = /^\d{4}-\d{2}-\d{2}$/;
const JSON_TYPE = "application/json";
const SSE_TYPE = "text/event-stream";

const essence = (contentType: string | undefined): string => (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

const isUtf8Json = (contentType: string | undefined): boolean =>
  /^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?\s*$/i.test(contentType ?? "");

const RESPONSE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const jsonResponse = (status: number, body: unknown, headers: Readonly<Record<string, string>> = {}) =>
  HttpServerResponse.text(JSON.stringify(body), {
    status,
    contentType: JSON_TYPE,
    headers: { ...RESPONSE_HEADERS, ...headers },
  });

const refusal = (error: ProxyError): readonly [status: number, code: number, message: string] => {
  switch (error._tag) {
    case "McpRouteNotFound":
    case "McpServerNotAllowed":
      return [404, -32004, "unknown MCP server"];
    case "McpMethodNotAllowed":
      return [405, -32600, "method not allowed"];
    case "McpSessionRefused":
      return [401, -32000, "invalid or expired session token"];
    case "McpAuthorizerUnavailable":
      return [503, -32000, "session unavailable"];
    case "McpCredentialUnavailable":
      return [502, -32000, "no credential for this MCP server"];
    case "McpEndpointInvalid":
      return [502, -32000, "MCP server is misconfigured"];
    case "McpRequestInvalid":
      return [400, error.reason === "json" ? -32700 : -32600, `invalid request: ${error.reason}`];
    case "McpRequestContentType":
      return [415, -32600, "expected application/json"];
    case "McpRequestTooLarge":
      return [413, -32600, `request body exceeds ${error.maxBytes} bytes`];
    case "McpRequestTimeout":
      return [408, -32000, "request body timed out"];
    case "McpSessionMismatch":
      return [404, -32001, "session not found"];
    case "McpUpstreamStatus":
      return [error.status, -32000, `MCP server answered ${error.status}`];
    case "McpUpstreamTimeout":
      return [504, -32000, "MCP server timed out"];
    case "McpUpstreamFailed":
      return [502, -32000, `MCP server failed: ${error.reason}`];
  }
};

const refuse = (error: ProxyError) => {
  const [status, code, message] = refusal(error);
  return jsonResponse(
    status,
    Policy.rpcError(null, code, message),
    error._tag === "McpMethodNotAllowed" ? { allow: "POST, GET, DELETE" } : {},
  );
};

/** Read a whole body, refusing it as soon as it exceeds `max`. */
const collect = <E, TooLarge>(body: Stream.Stream<Uint8Array, E>, max: number, tooLarge: () => TooLarge) =>
  Stream.runFoldEffect(
    body,
    () => ({ size: 0, chunks: new Array<Uint8Array>() }),
    (acc, chunk) => {
      const size = acc.size + chunk.length;
      if (size > max) return Effect.fail(tooLarge());
      acc.chunks.push(chunk);
      return Effect.succeed({ size, chunks: acc.chunks });
    },
  ).pipe(
    Effect.map(({ size, chunks }) => {
      const out = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      return out;
    }),
  );

/** A per-session credential wins, but only for the endpoint it was minted for. */
const endpointOf = (
  spec: McpServerSpec,
  credential: SessionMcpCredential | undefined,
): Effect.Effect<string, Errors.McpEndpointInvalid> =>
  Effect.gen(function* () {
    if (spec.url !== undefined && credential?.url !== undefined && spec.url !== credential.url) {
      return yield* new Errors.McpEndpointInvalid();
    }
    const url = URL.parse(spec.url ?? credential?.url ?? "");
    if (url === null || url.protocol !== "https:" || url.username !== "" || url.password !== "") {
      return yield* new Errors.McpEndpointInvalid();
    }
    url.hash = "";
    return url.href;
  });

export const layerMcpProxy = (
  options: McpProxyOptions,
): Layer.Layer<McpProxy, never, HttpClient.HttpClient | McpServerRegistry | CredentialVault | McpSessionAuthorizer | McpAudit> =>
  Layer.effect(
    McpProxy,
    Effect.gen(function* () {
      const http = HttpClient.withScope(yield* HttpClient.HttpClient);
      const registry = yield* McpServerRegistry;
      const vault = yield* CredentialVault;
      const authorizer = yield* McpSessionAuthorizer;
      const audit = yield* McpAudit;
      const maxRequestBytes = options.maxRequestBytes ?? 1024 * 1024;
      const maxMessageBytes = options.maxMessageBytes ?? 8 * 1024 * 1024;
      const idleTimeout = options.idleTimeout ?? Duration.seconds(30);

      const credentialOf = (spec: McpServerSpec, session: SessionMcpCredential | undefined) =>
        Effect.gen(function* () {
          if (session !== undefined) return session.bearer;
          switch (spec.auth._tag) {
            case "None":
              return undefined;
            case "Bearer":
              return yield* vault.mcpSecret(spec.auth.secret).pipe(
                Effect.mapError(() => new Errors.McpCredentialUnavailable()),
              );
            case "Install":
            case "Session":
              return yield* new Errors.McpCredentialUnavailable();
          }
        }).pipe(
          Effect.filterOrFail(
            (bearer) => bearer === undefined || CREDENTIAL.test(Redacted.value(bearer)),
            () => new Errors.McpCredentialUnavailable(),
          ),
        );

      const readBody = Effect.fnUntraced(function* (request: HttpServerRequest) {
        if (!isUtf8Json(request.headers["content-type"])) return yield* new Errors.McpRequestContentType();
        if ((request.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity") {
          return yield* new Errors.McpRequestInvalid({ reason: "content-encoding" });
        }
        const tooLarge = () => new Errors.McpRequestTooLarge({ maxBytes: maxRequestBytes });
        if (Number(request.headers["content-length"] ?? "0") > maxRequestBytes) return yield* tooLarge();
        const unreadable = () => new Errors.McpRequestInvalid({ reason: "body" });
        const bytes = yield* collect(Stream.mapError(request.stream, unreadable), maxRequestBytes, tooLarge).pipe(
          Effect.timeoutOrElse({
            duration: idleTimeout,
            orElse: () => Effect.fail(new Errors.McpRequestTimeout()),
          }),
        );
        const text = yield* Effect.try({
          try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
          catch: () => new Errors.McpRequestInvalid({ reason: "json" }),
        });
        return { bytes, text };
      });

      /** The only client headers that travel upstream. */
      const clientHeaders = Effect.fnUntraced(function* (
        request: HttpServerRequest,
        binding: SessionBinding.BindingScope,
      ) {
        const invalid = () => new Errors.McpRequestInvalid({ reason: "header" });
        const version = request.headers["mcp-protocol-version"];
        if (version !== undefined && !PROTOCOL_VERSION.test(version)) return yield* invalid();
        const accept = request.headers["accept"] ?? `${JSON_TYPE}, ${SSE_TYPE}`;
        if (!VISIBLE.test(accept)) return yield* invalid();
        const bound = request.headers["mcp-session-id"];
        const upstreamId = bound === undefined ? Option.none() : yield* SessionBinding.unbind(options.signingKey, binding, bound);
        if (bound !== undefined && Option.isNone(upstreamId)) return yield* new Errors.McpSessionMismatch();
        const lastEvent = request.headers["last-event-id"];
        // Without a bound session an event id could resume someone else's stream.
        if (lastEvent !== undefined && (Option.isNone(upstreamId) || !VISIBLE.test(lastEvent))) return yield* invalid();
        return {
          accept,
          ...(version === undefined ? {} : { "mcp-protocol-version": version }),
          ...(Option.isNone(upstreamId) ? {} : { "mcp-session-id": upstreamId.value }),
          ...(lastEvent === undefined ? {} : { "last-event-id": lastEvent }),
        };
      });

      const upstreamBody = (response: HttpClientResponse.HttpClientResponse, method: Method) => {
        const body = response.stream.pipe(
          Stream.catchCause((cause) => {
            const error = cause.reasons.find((reason) => reason._tag === "Fail")?.error;
            if (error?.reason._tag === "EmptyBodyError") return Stream.empty;
            if (cause.reasons.some((reason) => reason._tag === "Interrupt")) return Stream.fromEffect(Effect.interrupt);
            return Stream.fail(new Errors.McpUpstreamFailed({ reason: "transport" }));
          }),
          Stream.filter((chunk) => chunk.length > 0),
        );
        return method === "GET"
          ? body
          : Stream.timeoutOrElse(body, {
              duration: idleTimeout,
              orElse: () => Stream.fail(new Errors.McpUpstreamTimeout()),
            });
      };

      const filterSse = <E>(policy: Policy.ToolPolicy, body: Stream.Stream<Uint8Array, E>) =>
        body.pipe(
          Stream.decodeText,
          Stream.mapAccumEffect(
            () => Sse.initial,
            (state: Sse.SseState, text) =>
              Effect.fromResult(Sse.feed(state, text, maxMessageBytes)).pipe(
                Effect.mapError(() => new Errors.McpUpstreamFailed({ reason: "too-large" })),
              ),
          ),
          Stream.map((frame) => {
            if (frame.data === undefined || frame.data === "") return Sse.serialize(frame);
            const data = Policy.filterText(policy, frame.data);
            if (Option.isSome(data)) return Sse.serialize({ ...frame, data: data.value });
            // Not a message; the id still counts for resumption.
            return Sse.serialize({ comments: [], ...(frame.id === undefined ? {} : { id: frame.id }), data: "" });
          }),
          Stream.encodeText,
        );

      interface Call {
        readonly method: Method;
        readonly endpoint: string;
        readonly headers: Readonly<Record<string, string>>;
        readonly body: Uint8Array | undefined;
        readonly bearer: Redacted.Redacted<string> | undefined;
        readonly policy: Policy.ToolPolicy;
        readonly binding: SessionBinding.BindingScope;
      }

      const exchange = Effect.fnUntraced(function* (call: Call, scope: Scope.Closeable) {
        const base = HttpClientRequest.make(call.method)(call.endpoint, { headers: call.headers });
        const authorized =
          call.bearer === undefined ? base : HttpClientRequest.bearerToken(base, call.bearer);
        const request =
          call.body === undefined ? authorized : HttpClientRequest.bodyUint8Array(authorized, call.body, JSON_TYPE);
        const sent = http.execute(request).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          // Neither the endpoint (it may hold a key) nor our trace ids leave this process.
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.mapError(() => new Errors.McpUpstreamFailed({ reason: "transport" })),
        );
        const response = yield* call.method === "GET"
          ? sent
          : Effect.timeoutOrElse(sent, {
              duration: idleTimeout,
              orElse: () => Effect.fail(new Errors.McpUpstreamTimeout()),
            });
        const { status } = response;
        if (status >= 400 && status < 600) return yield* new Errors.McpUpstreamStatus({ status });
        if (status >= 300 && status < 400) return yield* new Errors.McpUpstreamFailed({ reason: "redirect" });
        if (status < 200 || status >= 600) return yield* new Errors.McpUpstreamFailed({ reason: "status" });

        const upstreamId = response.headers["mcp-session-id"];
        const echoed = call.bearer !== undefined && upstreamId?.includes(Redacted.value(call.bearer)) === true;
        const boundId =
          upstreamId === undefined || echoed
            ? Option.none()
            : yield* SessionBinding.bind(options.signingKey, call.binding, upstreamId);
        if (upstreamId !== undefined && Option.isNone(boundId)) {
          return yield* new Errors.McpUpstreamFailed({ reason: "session-id" });
        }
        const version = response.headers["mcp-protocol-version"];
        const headers = {
          ...RESPONSE_HEADERS,
          ...(Option.isNone(boundId) ? {} : { "mcp-session-id": boundId.value }),
          ...(version !== undefined && PROTOCOL_VERSION.test(version) ? { "mcp-protocol-version": version } : {}),
        };
        if (call.method === "DELETE" || status === 202 || status === 204 || status === 205) {
          return { response: HttpServerResponse.empty({ status, headers }), streaming: false };
        }

        const contentType = essence(response.headers["content-type"]);
        const body = upstreamBody(response, call.method);
        const clean = scrub(call.bearer === undefined ? undefined : Redacted.value(call.bearer));
        const stream = <E>(content: Stream.Stream<Uint8Array, E>, type: string) => ({
          response: HttpServerResponse.stream(
            clean(content).pipe(Stream.ensuring(Scope.close(scope, Exit.void))),
            { status, headers, contentType: type },
          ),
          streaming: true,
        });

        if (Policy.isUnrestricted(call.policy)) {
          // Never the upstream's own words in a header.
          const known = contentType === JSON_TYPE || contentType === SSE_TYPE;
          return stream(body, known ? contentType : "application/octet-stream");
        }
        if (contentType === SSE_TYPE) return stream(filterSse(call.policy, body), SSE_TYPE);
        if (contentType !== JSON_TYPE) return yield* new Errors.McpUpstreamFailed({ reason: "content-type" });
        const bytes = yield* collect(body, maxMessageBytes, () => new Errors.McpUpstreamFailed({ reason: "too-large" }));
        const filtered = Policy.filterText(call.policy, new TextDecoder().decode(bytes));
        if (Option.isNone(filtered)) return yield* new Errors.McpUpstreamFailed({ reason: "json" });
        const content = Stream.make(new TextEncoder().encode(filtered.value));
        return {
          response: HttpServerResponse.stream(clean(content), { status, headers, contentType: JSON_TYPE }),
          streaming: false,
        };
      });

      const policyFor = (spec: McpServerSpec, grant: McpGrant): Effect.Effect<Policy.ToolPolicy, Errors.McpServerNotAllowed> => {
        const granted = Object.hasOwn(grant.servers, spec.name) ? grant.servers[spec.name] : undefined;
        return granted === undefined
          ? Effect.fail(new Errors.McpServerNotAllowed())
          : Effect.succeed({ spec, agentAllow: granted.allow });
      };

      const proxied = Effect.fnUntraced(function* (request: HttpServerRequest, route: McpRoute) {
        const { method } = request;
        if (!isMethod(method)) return yield* new Errors.McpMethodNotAllowed();
        const bearer = BEARER.exec(request.headers["authorization"] ?? "")?.[1] ?? "";
        const grant = yield* authorizer.authorize(route.sessionKey, Redacted.make(bearer));
        const spec = yield* registry.get(route.server).pipe(
          Effect.mapError(() => new Errors.McpServerNotAllowed()),
        );
        const policy = yield* policyFor(spec, grant);
        const session = Object.hasOwn(grant.credentials, route.server) ? grant.credentials[route.server] : undefined;
        const endpoint = yield* endpointOf(spec, session);
        const binding = { ...route, endpoint };
        const headers = {
          ...(yield* clientHeaders(request, binding)),
          "accept-encoding": "identity",
          // Only the requester that brought the credential learns about its own session.
          ...(session === undefined
            ? {}
            : { "x-sortie-session": route.sessionKey, "x-sortie-depth": String(grant.depth + 1) }),
        };
        const body = method === "POST" ? yield* readBody(request) : undefined;
        if (body !== undefined) {
          const decision = yield* Effect.fromResult(Policy.inspect(policy, body.text));
          if (decision.calls.length > 0) {
            yield* audit.record(
              route.sessionKey,
              decision.calls.map((call) => ({ server: route.server, ...call })),
            );
          }
          if (decision._tag === "Deny") {
            yield* Effect.logInfo("mcp tool call denied");
            return decision.reply === undefined
              ? HttpServerResponse.empty({ status: 202, headers: RESPONSE_HEADERS })
              : jsonResponse(200, decision.reply);
          }
        }
        const upstreamBearer = yield* credentialOf(spec, session);
        const scope = yield* Scope.make();
        return yield* exchange(
          { method, endpoint, headers, body: body?.bytes, bearer: upstreamBearer, policy, binding },
          scope,
        ).pipe(
          // A streamed body owns the scope from here; everything else releases the upstream now.
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && exit.value.streaming ? Effect.void : Scope.close(scope, Exit.void),
          ),
          Effect.map(({ response }) => response),
        );
      });

      return McpProxy.of({
        handle: (request) => {
          const route = ServerRequest.toURL(request).pipe(Option.flatMap((url) => parseMcpRoute(url.pathname)));
          if (Option.isNone(route)) return Effect.succeed(refuse(new Errors.McpRouteNotFound()));
          return proxied(request, route.value).pipe(
            Effect.catch((error: ProxyError) =>
              Effect.logInfo("mcp request refused").pipe(
                Effect.annotateLogs({ error: error._tag }),
                Effect.as(refuse(error)),
              ),
            ),
            // The defect itself may quote a request, so it is not logged.
            Effect.catchDefect(() =>
              Effect.logError("mcp proxy defect").pipe(
                Effect.as(refuse(new Errors.McpUpstreamFailed({ reason: "transport" }))),
              ),
            ),
            Effect.annotateLogs({ mcpServer: route.value.server }),
          );
        },
      });
    }),
  );
