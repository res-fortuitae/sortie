/** What the fakes share: an app is an effect from a request to a response, whoever asks. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

export type Reply = HttpServerResponse.HttpServerResponse;
type ServerRequest = HttpServerRequest.HttpServerRequest;

/** Answers every request; nothing escapes it. */
export type FakeApp = Effect.Effect<Reply, never, ServerRequest | Scope.Scope>;

/** A fake: its app, and its state for tests to read and arrange. */
export interface Fake<State> {
  readonly app: FakeApp;
  readonly state: Ref.Ref<State>;
}

/** Origin the fake was asked at: what the URLs in its answers start with. */
export class BaseUrl extends Context.Reference<string>("@sortie/fakes/BaseUrl", {
  defaultValue: () => "http://fake.test",
}) {}

export interface Asked {
  readonly request: ServerRequest;
  readonly url: URL;
  readonly baseUrl: string;
  readonly params: Readonly<Record<string, string | undefined>>;
}

const asked = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const baseUrl = yield* BaseUrl;
  return { request, baseUrl, url: new URL(request.originalUrl, baseUrl), params: yield* HttpRouter.params };
});

type Handler = (asked: Asked) => Effect.Effect<Reply, HttpServerError.HttpServerError, Scope.Scope>;

export const route = (method: "GET" | "POST" | "PATCH" | "*", path: "*" | `/${string}`, handler: Handler) =>
  HttpRouter.route(method, path, Effect.flatMap(asked, handler));

export const makeApp = (
  routes: ReadonlyArray<ReturnType<typeof route>>,
  unmatched: Handler,
): Effect.Effect<FakeApp, never, Scope.Scope> =>
  HttpRouter.toHttpEffect(HttpRouter.addAll([...routes, route("*", "*", unmatched)])).pipe(
    Effect.map((app) =>
      app.pipe(
        Effect.catchCause((cause) =>
          Effect.logError("fake server error", cause).pipe(Effect.as(json({ message: "fake server error" }, 500))),
        ),
      ),
    ),
  );

/** An `HttpClient` that asks each app at its origin, in this process and on this clock. */
export const layerFakeClient = (apps: Readonly<Record<string, FakeApp>>): Layer.Layer<HttpClient.HttpClient> =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const app = apps[url.origin];
      if (app === undefined) return Effect.die(new Error(`no fake at ${url.origin}`));
      return app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromClientRequest(request)),
        Effect.provideService(BaseUrl, url.origin),
        Effect.scoped,
        Effect.map((response) => HttpServerResponse.toClientResponse(response, { request })),
      );
    }),
  );

export interface ListenOptions {
  /** 0 picks a free port (tests). */
  readonly port?: number;
  /** Bind address. Defaults to `0.0.0.0` so containers can reach the fakes. */
  readonly hostname?: string;
  /** Host used in the advertised `url`. Defaults to `localhost`. */
  readonly publicHost?: string;
}

export interface Listening {
  /** Base URL, e.g. `http://localhost:4101`. */
  readonly url: string;
  readonly port: number;
}

/** The app on a Bun server, while the scope is open. */
export const listen = (app: FakeApp, options: ListenOptions, defaultPort: number): Effect.Effect<Listening, never, Scope.Scope> =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: options.port ?? defaultPort,
          hostname: options.hostname ?? "0.0.0.0",
          idleTimeout: 255,
          fetch: (request): Promise<Response> => handle(request),
        }),
      ),
      (running) => Effect.promise(() => running.stop(true)),
    );
    const port = server.port ?? 0;
    const url = `http://${options.publicHost ?? "localhost"}:${port}`;
    const handle = HttpEffect.toWebHandlerWith<never, ServerRequest | Scope.Scope>(context)(
      app.pipe(Effect.provideService(BaseUrl, url)),
    );
    return { url, port };
  });

/** A running fake, for code that is not an effect. */
export interface FakeServer<State> extends Listening {
  /** As it is now. */
  readonly state: State;
  readonly stop: () => Promise<void>;
}

export const startFake = <State, Extra extends object>(
  fake: Effect.Effect<Fake<State> & Extra, never, Scope.Scope>,
  options: ListenOptions,
  defaultPort: number,
): { readonly server: FakeServer<State>; readonly fake: Fake<State> & Extra } => {
  const scope = Effect.runSync(Scope.make());
  const started = Effect.runSync(
    Effect.gen(function* () {
      const built = yield* fake;
      return { built, listening: yield* listen(built.app, options, defaultPort) };
    }).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  return {
    fake: started.built,
    server: {
      ...started.listening,
      get state() {
        return Ref.getUnsafe(started.built.state);
      },
      stop: () => Effect.runPromise(Effect.ignoreCause(Scope.close(scope, Exit.void))),
    },
  };
};

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Reply =>
  HttpServerResponse.text(JSON.stringify(body), { status, headers, contentType: "application/json; charset=utf-8" });

export const redirect = (location: string): Reply => HttpServerResponse.redirect(location, { status: 302 });

/** Sent on to `redirect_uri` with a code, as an authorization server does. */
export const authorized = (redirectUri: string, code: string, state: string | null): Reply => {
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (state !== null) target.searchParams.set("state", state);
  return redirect(target.toString());
};

export type JsonRecord = Readonly<Record<string, unknown>>;

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

const parse = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

/** `None`: not a JSON object. */
export const parseRecord = (text: string): Option.Option<JsonRecord> => parse(text);

export const readRecord = (request: ServerRequest) =>
  request.text.pipe(Effect.map((text) => Option.getOrElse(parseRecord(text), (): JsonRecord => ({}))));

/** Parse a JSON or `application/x-www-form-urlencoded` body into a flat record. */
export const readParams = (request: ServerRequest) =>
  request.text.pipe(
    Effect.map((text): Readonly<Record<string, string>> => {
      const isJson = (request.headers["content-type"] ?? "").includes("json") || text.trimStart().startsWith("{");
      return isJson
        ? Object.fromEntries(
            Object.entries(Option.getOrElse(parseRecord(text), (): JsonRecord => ({}))).map(([key, value]) => [
              key,
              typeof value === "string" ? value : String(value),
            ]),
          )
        : Object.fromEntries(new URLSearchParams(text));
    }),
  );

export const bearer = (request: ServerRequest): string | undefined => {
  const header = request.headers["authorization"];
  if (!header) return undefined;
  const match = /^(?:Bearer|token)\s+(.+)$/i.exec(header);
  return (match?.[1] ?? header).trim() || undefined;
};

export const randomHex = (bytes: number): Effect.Effect<string> =>
  Effect.replicateEffect(Random.nextIntBetween(0, 255), bytes).pipe(
    Effect.map((all) => all.map((byte) => byte.toString(16).padStart(2, "0")).join("")),
  );

export const randomId = (prefix: string, bytes = 12): Effect.Effect<string> =>
  Effect.map(randomHex(bytes), (hex) => `${prefix}${hex}`);

export const randomUuid: Effect.Effect<string> = Effect.map(randomHex(16), (hex) =>
  [hex.slice(0, 8), hex.slice(8, 12), `4${hex.slice(13, 16)}`, `8${hex.slice(17, 20)}`, hex.slice(20, 32)].join("-"),
);
