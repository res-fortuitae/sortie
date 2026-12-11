/**
 * A typed, signing client of `/v1`.
 *
 * Nothing is retried here: a repeated call must be signed again, so retry the
 * returned effect (create and message are idempotent by their keys).
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import { Authorization, type CreateSession, type SendMessage, SessionId, SortieApi } from "./Api.ts";
import { type HttpKey, IDEMPOTENCY_HEADER, sign, targetOf } from "./Signature.ts";

export const REQUEST_TIMEOUT = Duration.seconds(30);

export interface SortieClientOptions {
  /** Origin of the Worker. */
  readonly baseUrl: string;
  readonly key: HttpKey;
}

const invalidRequest = (request: HttpClientRequest.HttpClientRequest, description: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.InvalidUrlError({ request, description }),
  });

const layerAuthorization = ({ baseUrl, key }: SortieClientOptions) =>
  HttpApiMiddleware.layerClient(Authorization, ({ request, next }) =>
    Effect.gen(function* () {
      const absolute = HttpClientRequest.prependUrl(request, baseUrl);
      const url = HttpClientRequest.toUrl(absolute);
      if (Option.isNone(url)) return yield* Effect.fail(invalidRequest(absolute, "invalid sortie base URL"));
      const body = absolute.body._tag === "Uint8Array" ? new TextDecoder().decode(absolute.body.body) : "";
      const idempotencyKey = absolute.headers[IDEMPOTENCY_HEADER];
      const headers = yield* sign(key, {
        method: absolute.method,
        target: targetOf(url.value),
        body,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
      return yield* next(HttpClientRequest.setHeaders(absolute, headers));
    }),
  );

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const api = yield* HttpApiClient.makeWith(SortieApi, {
    // A redirect would carry the signed body (and its credentials) elsewhere.
    httpClient: HttpClient.transformResponse(http, (effect) =>
      effect.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
    ),
  });
  const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.timeout(effect, REQUEST_TIMEOUT);

  return {
    /** Repeat with the same key and request until it answers: the session is created once. */
    create: (idempotencyKey: string, payload: CreateSession) =>
      api.sessions.create({ headers: { "idempotency-key": idempotencyKey }, payload }).pipe(
        Effect.map(({ body, headers }) => ({ ...body, replayed: headers["idempotent-replayed"] !== undefined })),
        timed,
      ),
    message: (sessionId: SessionId, payload: SendMessage) =>
      api.sessions.message({ params: { id: sessionId }, payload }).pipe(
        Effect.map(({ body, headers }) => ({ ...body, replayed: headers["idempotent-replayed"] !== undefined })),
        timed,
      ),
    /** The final state when the session already ended. */
    stop: (sessionId: SessionId) => timed(api.sessions.stop({ params: { id: sessionId } })),
    get: (sessionId: SessionId) => timed(api.sessions.get({ params: { id: sessionId } })),
    events: (sessionId: SessionId, query: { readonly after?: number; readonly limit?: number } = {}) =>
      timed(api.sessions.events({ params: { id: sessionId }, query })),
    agents: api.agents.list().pipe(
      Effect.map(({ agents }) => agents),
      timed,
    ),
    /** Protocol capabilities the server supports; empty from servers that predate the list. */
    capabilities: api.agents.list().pipe(
      Effect.map(({ capabilities }) => capabilities ?? []),
      timed,
    ),
  };
});

export class SortieClient extends Context.Service<SortieClient, Effect.Success<typeof make>>()(
  "@sortie/client/SortieClient",
) {}

export const layerSortieClient = (
  options: SortieClientOptions,
): Layer.Layer<SortieClient, never, HttpClient.HttpClient> =>
  Layer.effect(SortieClient, make).pipe(Layer.provide(layerAuthorization(options)));
