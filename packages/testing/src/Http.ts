/** Requests in, answers out, and an upstream: all without a socket. */
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";

export const webRequest = (method: string, url: string, init: Omit<RequestInit, "method"> = {}) =>
  HttpServerRequest.fromWeb(new Request(url, { method, ...init }));

export const answer = <E, R>(handled: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  Effect.gen(function* () {
    const response = yield* handled;
    const web = HttpServerResponse.toWeb(response);
    return { status: web.status, headers: web.headers, text: yield* Effect.promise(() => web.text()) };
  });

/** An upstream in memory. */
export const layerUpstream = (
  reply: (request: HttpClientRequest.HttpClientRequest, url: URL) => Effect.Effect<Response>,
): Layer.Layer<HttpClient.HttpClient> =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      reply(request, url).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
    ),
  );
