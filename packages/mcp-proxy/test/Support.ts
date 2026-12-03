import {
  layerMcpServers,
  McpServerName,
  SessionKey,
  type McpServerSpec,
  type SessionMcpCredential,
} from "@sortie/core";
import { layerCredentialVaultMemory } from "@sortie/testing";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { layerMcpProxy, McpAudit, type McpAuditEntry, McpProxy, McpSessionAuthorizer, McpSessionRefused, type McpGrant, type McpProxyOptions } from "../src/index.ts";

export const LINEAR_SECRET = "lin_secret_0123456789abcdef";
export const SESSION_SECRET = "board-session-secret-9876543210";
export const BEARER = "vm-session-bearer-aaaa";
export const KEY = SessionKey.make("http_-board_-ses-1");
export const OTHER_KEY = SessionKey.make("http_-board_-ses-2");
const linear = McpServerName.make("linear");
const board = McpServerName.make("board");
const open = McpServerName.make("open");
const unset = McpServerName.make("unset");
const ungranted = McpServerName.make("ungranted");

const server = (name: McpServerName, overrides: Partial<McpServerSpec>): McpServerSpec => ({
  name, description: "test", auth: { _tag: "None" }, denyTools: [], ...overrides,
});

export const specs: ReadonlyArray<McpServerSpec> = [
  server(linear, { url: "https://linear.test/mcp", auth: { _tag: "Bearer", secret: "linear" }, denyTools: ["delete_issue"] }),
  server(board, { auth: { _tag: "Session" } }),
  server(open, { url: "https://open.test/mcp?key=endpoint-key-123456" }),
  server(unset, { url: "https://unset.test/mcp", auth: { _tag: "Bearer", secret: "unset" } }),
  server(ungranted, { url: "https://ungranted.test/mcp" }),
];

export const boardCredential: SessionMcpCredential = { bearer: Redacted.make(SESSION_SECRET), url: "https://board.test/mcp" };

export const grant = (overrides: Partial<McpGrant> = {}): McpGrant => ({
  servers: { [linear]: {}, [board]: {}, [open]: {}, [unset]: {} },
  depth: 1,
  credentials: { [board]: boardCredential },
  ...overrides,
});

export interface Captured {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}

/** The in-memory upstream: answers with a Response, or never when it returns `undefined`. */
export type Upstream = (request: Captured) => Response | undefined | Effect.Effect<Response, string>;

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

export interface Harness {
  readonly send: (path: string, init?: RequestInit) => Effect.Effect<Response>;
  readonly reply: (path: string, init?: RequestInit) => Effect.Effect<Reply>;
  readonly requests: ReadonlyArray<Captured>;
  readonly logs: ReadonlyArray<string>;
  readonly audited: ReadonlyArray<McpAuditEntry>;
}

const bodyText = (request: HttpClientRequest.HttpClientRequest): string =>
  request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";

export const path = (name: string, key: string = KEY) => `/mcp/${key}/${name}`;

export const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  body: typeof body === "string" ? body : JSON.stringify(body),
  headers: { authorization: `Bearer ${BEARER}`, "content-type": "application/json", ...headers },
});
export const get = (headers: Record<string, string> = {}, method = "GET"): RequestInit => ({
  method, headers: { authorization: `Bearer ${BEARER}`, accept: "text/event-stream", ...headers },
});

export const json = (value: unknown, init: { status?: number; headers?: Record<string, string> } = {}) =>
  new Response(typeof value === "string" ? value : JSON.stringify(value), {
    status: init.status ?? 200, headers: { "content-type": "application/json", ...init.headers },
  });

export const sse = (chunks: ReadonlyArray<string | Uint8Array>, options: { open?: boolean; onCancel?: () => void } = {}) => {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
        if (!options.open) controller.close();
      },
      cancel: () => options.onCancel?.(),
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};

export const run = <A, E>(
  upstream: Upstream,
  test: (harness: Harness) => Effect.Effect<A, E>,
  config: { grant?: McpGrant; options?: Partial<McpProxyOptions>; specs?: ReadonlyArray<McpServerSpec> } = {},
): Promise<A> => {
  const requests: Array<Captured> = [];
  const logs: Array<string> = [];
  const client = HttpClient.make((request, url, signal) =>
    Effect.suspend(() => {
      const captured: Captured = { method: request.method, url: url.toString(), headers: { ...request.headers }, body: bodyText(request), signal };
      requests.push(captured);
      const answer = upstream(captured);
      if (answer === undefined) return Effect.never;
      const response = Effect.isEffect(answer) ? answer : Effect.succeed(answer);
      return response.pipe(
        Effect.mapError((description) => new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, description }) })),
        Effect.map((web) => HttpClientResponse.fromWeb(request, web)),
      );
    }),
  );
  const audited: Array<McpAuditEntry> = [];
  const dependencies = Layer.mergeAll(
    Layer.succeed(McpAudit, { record: (_key, entries) => Effect.sync(() => void audited.push(...entries)) }),
    Layer.succeed(HttpClient.HttpClient, client),
    layerMcpServers(config.specs ?? specs),
    layerCredentialVaultMemory({ bootstrapMcpSecrets: { linear: Redacted.make(LINEAR_SECRET) } }),
    Layer.succeed(McpSessionAuthorizer, {
      authorize: (key, bearer) =>
        (key === KEY || key === OTHER_KEY) && Redacted.value(bearer) === BEARER
          ? Effect.succeed(config.grant ?? grant())
          : Effect.fail(new McpSessionRefused()),
    }),
  );
  const layer = layerMcpProxy({ signingKey: Redacted.make("signing-key"), ...config.options }).pipe(Layer.provide(dependencies));
  const logger = Logger.make((entry) => void logs.push(Bun.inspect(entry, { depth: 10 })));
  return Effect.gen(function* () {
    const proxy = yield* McpProxy;
    // Response bodies run outside the test fiber; they need its clock.
    const context = yield* Effect.context<never>();
    const send: Harness["send"] = (target, init) =>
      proxy.handle(ServerRequest.fromWeb(new Request(`https://worker.test${target}`, init))).pipe(Effect.map((r) => HttpServerResponse.toWeb(r, { context })));
    return yield* test({
      send,
      reply: (target, init) =>
        send(target, init).pipe(
          Effect.flatMap((r) => Effect.promise(async () => ({ status: r.status, headers: r.headers, text: await r.text() }))),
        ),
      requests,
      logs,
      audited,
    });
  }).pipe(Effect.provide(layer), Effect.provide(Logger.layer([logger])), Effect.provide(TestClock.layer()), Effect.runPromise);
};

/** Let already-scheduled fibers and stream pulls run. */
export const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.promise(() => Promise.resolve()).pipe(Effect.andThen(Effect.yieldNow)), { discard: true });

