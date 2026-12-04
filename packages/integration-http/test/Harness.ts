import {
  ConcurrencyLimit,
  isTerminalStatus,
  layerSortieClient,
  MessageAccepted,
  RepositoryNotAllowed,
  SessionClosed,
  SessionId,
  SessionNotFound,
  type SessionStatus,
  type SessionView,
  Signature,
  Unavailable,
} from "@sortie/client";
import {
  AgentName,
  type CredentialVault,
  type HttpKey,
  type IdempotencyStore,
  layerMcpServers,
  layerTriggerAllowlist,
  type McpServerSpec,
  McpServerName,
  type OwnerSettings,
  type SessionEvent,
} from "@sortie/core";
import {
  layerAgentRegistryTest,
  layerCredentialVaultMemory,
  layerIdempotencyMemory,
  layerIdsTest,
  makeAgentBundle,
} from "@sortie/testing";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as TestClock from "effect/testing/TestClock";
import { type GatewayCreate, type GatewayMessage, type HttpApiSettings, layerHttpApi, SessionGateway } from "../src/index.ts";

export const ORIGIN = "https://sortie.example";
export const NOW = Date.parse("2026-12-03T10:00:00.000Z");

export const key = (id: string, secret = `secret-${id}`): HttpKey => ({ id, secret: Redacted.make(secret) });
export const K1 = key("k1");
export const K2 = key("k2");

export const settings = (overrides: Partial<HttpApiSettings> = {}): HttpApiSettings => ({
  keys: [K1],
  callbackHosts: ["board.example"],
  maxDepth: 3,
  owner: { id: "owner-1" },
  ...overrides,
});

const owner = (userIds: ReadonlyArray<string>): OwnerSettings => ({
  linear: { organizationIds: [], userIds: [] },
  slack: { teamIds: [], userIds: [] },
  github: { userIds: [], repositoryIds: [], installationIds: [] },
  http: { userIds },
});

const server = (name: string, spec: Partial<McpServerSpec>): McpServerSpec => ({
  name: McpServerName.make(name),
  description: name,
  auth: { _tag: "Session" },
  denyTools: [],
  ...spec,
});

export const SERVERS: ReadonlyArray<McpServerSpec> = [
  server("board", {}),
  server("fixed", { url: "https://fixed.example/mcp" }),
  server("shared", { url: "https://shared.example/mcp", auth: { _tag: "Bearer", secret: "shared" } }),
  server("other", {}),
];

type CreateFailure = RepositoryNotAllowed | ConcurrencyLimit | Unavailable;

/** Sessions in a map; `failNext` makes the next create fail, `onCreate` runs inside it. */
export class TestGateway extends Context.Service<
  TestGateway,
  {
    readonly creates: Ref.Ref<ReadonlyArray<GatewayCreate>>;
    readonly messages: Ref.Ref<ReadonlyArray<GatewayMessage>>;
    readonly stops: Ref.Ref<number>;
    readonly events: Ref.Ref<ReadonlyArray<SessionEvent>>;
    readonly failNext: Ref.Ref<CreateFailure | null>;
    readonly onCreate: Ref.Ref<Effect.Effect<void>>;
    readonly setStatus: (sessionId: string, status: SessionStatus) => Effect.Effect<void>;
  }
>()("test/TestGateway") {}

const view = (sessionId: string, agent: AgentName, status: SessionStatus, at: number): SessionView => ({
  sessionId: SessionId.make(sessionId),
  agent,
  status,
  repo: null,
  branch: null,
  pullRequest: null,
  cost: { usd: 0, turns: 0, estimated: true },
  startedAt: DateTime.makeUnsafe(at),
  updatedAt: DateTime.makeUnsafe(at),
  lastEventSeq: 0,
  callbackFailed: false,
  metadata: {},
  handoff: null,
  error: null,
});

const layerGateway: Layer.Layer<SessionGateway | TestGateway> = Layer.effectContext(
  Effect.gen(function* () {
    const sessions = yield* Ref.make<ReadonlyMap<string, SessionView>>(new Map());
    const creates = yield* Ref.make<ReadonlyArray<GatewayCreate>>([]);
    const messages = yield* Ref.make<ReadonlyArray<GatewayMessage>>([]);
    const stops = yield* Ref.make(0);
    const events = yield* Ref.make<ReadonlyArray<SessionEvent>>([]);
    const failNext = yield* Ref.make<CreateFailure | null>(null);
    const onCreate = yield* Ref.make<Effect.Effect<void>>(Effect.void);

    const find = (sessionId: string) =>
      Ref.get(sessions).pipe(
        Effect.flatMap((map) => {
          const found = map.get(sessionId);
          return found
            ? Effect.succeed(found)
            : Effect.fail(new SessionNotFound({ sessionId, message: "No such session." }));
        }),
      );
    const setStatus = (sessionId: string, status: SessionStatus) =>
      Ref.update(sessions, (map) => {
        const found = map.get(sessionId);
        return found ? new Map(map).set(sessionId, { ...found, status }) : map;
      });

    const gateway = SessionGateway.of({
      create: (request) =>
        Effect.gen(function* () {
          yield* Ref.update(creates, (all) => [...all, request]);
          yield* Effect.flatten(Ref.get(onCreate));
          const failure = yield* Ref.getAndSet(failNext, null);
          if (failure) return yield* Effect.fail(failure);
          const id = request.event.externalSessionId;
          yield* Ref.update(sessions, (map) =>
            map.has(id) ? map : new Map(map).set(id, view(id, request.agent, "queued", NOW)),
          );
          return "queued" as const;
        }),
      message: (request) =>
        Effect.gen(function* () {
          const { status } = yield* find(request.sessionId);
          if (status === "stopped") {
            return yield* new SessionClosed({ sessionId: request.sessionId, message: "The session ended." });
          }
          yield* Ref.update(messages, (all) => [...all, request]);
          return MessageAccepted.make({ status });
        }),
      stop: ({ sessionId }) =>
        Effect.gen(function* () {
          const { status } = yield* find(sessionId);
          yield* Ref.update(stops, (n) => n + 1);
          if (!isTerminalStatus(status)) yield* setStatus(sessionId, "stopping");
          return yield* find(sessionId);
        }),
      status: ({ sessionId }) => find(sessionId),
      events: ({ sessionId, after, limit }) =>
        Effect.gen(function* () {
          yield* find(sessionId);
          const all = yield* Ref.get(events);
          return {
            events: all.filter((event) => event.seq > after).slice(0, limit),
            firstSeq: 1,
            lastSeq: all.length,
          };
        }),
    });
    return Context.make(SessionGateway, gateway).pipe(
      Context.add(TestGateway, { creates, messages, stops, events, failNext, onCreate, setStatus }),
    );
  }),
);

export interface ServerOptions extends Partial<HttpApiSettings> {
  readonly httpUserIds?: ReadonlyArray<string>;
}

/** The whole API in memory: a request in, a response out. */
export class TestServer extends Context.Service<
  TestServer,
  {
    readonly fetch: (request: Request) => Effect.Effect<Response>;
    /** Every response body so far. */
    readonly bodies: Ref.Ref<ReadonlyArray<string>>;
  }
>()("test/TestServer") {}

const servers = (...names: ReadonlyArray<string>) =>
  Object.fromEntries(names.map((name) => [McpServerName.make(name), {}]));

const bundles = [
  makeAgentBundle({ name: AgentName.make("reviewer"), mcp: servers("board", "fixed", "shared") }),
  makeAgentBundle({ name: AgentName.make("planner") }),
] as const;

export const layerTestServer = ({ httpUserIds = [], ...overrides }: ServerOptions = {}) =>
  Layer.effect(
    TestServer,
    Effect.gen(function* () {
      const app = yield* HttpRouter.toHttpEffect(
        layerHttpApi(settings(overrides)).pipe(Layer.provide(HttpServer.layerServices)),
      );
      const handler = HttpEffect.toWebHandlerWith<never, HttpServerRequest.HttpServerRequest | Scope.Scope>(
        yield* Effect.context<never>(),
      )(app);
      const bodies = yield* Ref.make<ReadonlyArray<string>>([]);
      return TestServer.of({
        bodies,
        fetch: (request) =>
          Effect.promise(async () => {
            const response = await handler(request);
            return { response, text: await response.clone().text() };
          }).pipe(
            Effect.tap(({ text }) => Ref.update(bodies, (all) => [...all, text])),
            Effect.map(({ response }) => response),
          ),
      });
    }),
  ).pipe(
    Layer.provide([
      layerAgentRegistryTest(bundles),
      layerMcpServers(SERVERS),
      layerTriggerAllowlist(owner(httpUserIds)),
      layerIdsTest,
    ]),
    Layer.provideMerge(Layer.mergeAll(layerGateway, layerIdempotencyMemory, layerCredentialVaultMemory())),
  );

/** An `HttpClient` that talks to the in-memory server. */
export const layerHttpClient = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(TestServer, (server) =>
    HttpClient.make((request) =>
      HttpClientRequest.toWeb(request).pipe(
        Effect.orDie,
        Effect.flatMap(server.fetch),
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      ),
    ),
  ),
);

export const layerClient = (signingKey: HttpKey = K1) =>
  layerSortieClient({ baseUrl: ORIGIN, key: signingKey }).pipe(Layer.provide(layerHttpClient));

type Services = TestServer | SessionGateway | TestGateway | IdempotencyStore | CredentialVault;

/** Runs against a fresh server, at `NOW`. */
export const run = <A, E>(
  effect: Effect.Effect<A, E, Services | Scope.Scope>,
  options: ServerOptions = {},
): Promise<A> =>
  Effect.andThen(TestClock.setTime(NOW), effect).pipe(
    Effect.provide(layerTestServer(options)),
    Effect.provide(TestClock.layer()),
    Effect.scoped,
    Effect.runPromise,
  );

export interface RawOptions {
  readonly key?: HttpKey;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  /** Changes the signed request before it is sent. */
  readonly tamper?: (request: { path: string; method: string; body: string; headers: Record<string, string> }) => void;
}

/** A hand-signed request. */
export const raw = (path: string, options: RawOptions = {}) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const body =
      options.body === undefined ? "" : typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    const signature = yield* Signature.sign(options.key ?? K1, { method, target: path, body });
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...signature,
      ...options.headers,
    };
    const sent = { path, method, body, headers };
    options.tamper?.(sent);
    const send = (headers: Readonly<Record<string, string>> = {}) =>
      server.fetch(
        new Request(`${ORIGIN}${sent.path}`, {
          method: sent.method,
          headers: { ...sent.headers, ...headers },
          ...(sent.method === "GET" ? {} : { body: sent.body }),
        }),
      );
    const response = yield* send();
    const text = yield* Effect.promise(() => response.text());
    const json: unknown = text.startsWith("{") ? JSON.parse(text) : text;
    return { status: response.status, headers: response.headers, json, sent, resend: send };
  });
