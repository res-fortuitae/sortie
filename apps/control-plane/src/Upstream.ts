/**
 * Shared plumbing for the reverse proxies: absolute request URLs, bounded
 * body buffering and streaming an upstream's answer back unchanged.
 */
import * as Effect from "effect/Effect";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { HttpMethod } from "effect/http/HttpMethod";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerRequestModule from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** Carries no cause: an HTTP error holds the request, and so its credential. */
export class UpstreamError extends Data.TaggedError("UpstreamError")<{
  readonly reason: string;
}> {}

export class BodyTooLarge extends Data.TaggedError("BodyTooLarge")<{
  readonly limit: number;
}> {}

/** Does an answer end with the scope it was asked for in? Only a caller that manages one says so. */
class EndsWithScope extends Context.Reference<boolean>("@sortie/control-plane/EndsWithScope", {
  defaultValue: () => false,
}) {}

/** For a caller whose scope is the life of the answer: closing it aborts the upstream. */
export const endingWithScope = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transformResponse(client, Effect.provideService(EndsWithScope, true));

/**
 * Every request sortie makes: no redirect is followed with its credentials, no
 * trace ids travel along, and an unread body is left alone. By itself the
 * client aborts it when it is collected, at a moment when workerd allows no
 * I/O: that resets the Durable Object.
 */
export const outbound = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transformResponse(HttpClient.withScope(client), (effect) =>
    Effect.all([Effect.serviceOption(Scope.Scope), EndsWithScope]).pipe(
      Effect.flatMap(([ambient, ends]) =>
        Effect.provideServiceEffect(
          effect,
          Scope.Scope,
          ends && Option.isSome(ambient) ? Effect.succeed(ambient.value) : Scope.make(),
        ),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    ),
  );

/** `fetch`, which keeps no cookies on a Worker. */
export const layerHttpClient: Layer.Layer<HttpClient.HttpClient> = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, outbound),
).pipe(Layer.provide(FetchHttpClient.layer));

/** The absolute URL of the incoming request. */
export const requestUrl = (request: HttpServerRequest): URL => {
  const source = request.source;
  if (typeof Request !== "undefined" && source instanceof Request) return new URL(source.url);
  return Option.getOrElse(HttpServerRequestModule.toURL(request), () => new URL(request.url, "http://localhost"));
};

export const requestHeaders = (request: HttpServerRequest): Headers => new Headers(Object.entries(request.headers));

/** The request body, refused as soon as it is larger than `limit` bytes. */
export const readBody = (request: HttpServerRequest, limit: number): Effect.Effect<Uint8Array, BodyTooLarge> => {
  const declared = Number(request.headers["content-length"] ?? "NaN");
  if (Number.isFinite(declared) && declared > limit) return Effect.fail(new BodyTooLarge({ limit }));
  return request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(limit)),
    Effect.catch((error) =>
      error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
        ? Effect.fail(new BodyTooLarge({ limit }))
        : Effect.succeed(new ArrayBuffer(0)),
    ),
    Effect.filterOrFail(
      (buffer) => buffer.byteLength <= limit,
      () => new BodyTooLarge({ limit }),
    ),
    Effect.map((buffer) => new Uint8Array(buffer)),
  );
};

const concat = (parts: ReadonlyArray<Uint8Array>, size: number): Uint8Array => {
  const out = new Uint8Array(size);
  parts.reduce((offset, part) => {
    out.set(part, offset);
    return offset + part.length;
  }, 0);
  return out;
};

/** Inflate a gzip body (git may gzip request bodies) to at most `limit` bytes. */
export const gunzip = (body: Uint8Array<ArrayBuffer>, limit: number): Effect.Effect<Uint8Array, UpstreamError | BodyTooLarge> =>
  Stream.fromReadableStream({
    evaluate: () => new Blob([body]).stream().pipeThrough(new DecompressionStream("gzip")),
    onError: () => new UpstreamError({ reason: "invalid gzip" }),
  }).pipe(
    Stream.runFoldEffect(
      () => ({ size: 0, parts: new Array<Uint8Array>() }),
      (read, part: Uint8Array) =>
        read.size + part.length > limit
          ? Effect.fail(new BodyTooLarge({ limit }))
          : Effect.succeed({ size: read.size + part.length, parts: [...read.parts, part] }),
    ),
    Effect.map(({ parts, size }) => concat(parts, size)),
  );

/** Response headers that must not be copied from a decoded upstream body. */
const STRIPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "set-cookie",
]);

export interface Forwarded {
  readonly method: HttpMethod;
  readonly url: string;
  readonly headers: Headers;
  readonly body?: Uint8Array | undefined;
}

/** Send upstream and stream the answer back as it is. */
export const forward = (
  client: HttpClient.HttpClient,
  { method, url, headers, body }: Forwarded,
): Effect.Effect<HttpServerResponse.HttpServerResponse, UpstreamError> => {
  const request = HttpClientRequest.make(method)(url, { headers });
  return client
    .execute(
      body === undefined
        ? request
        : HttpClientRequest.bodyUint8Array(request, body, headers.get("content-type") ?? "application/octet-stream"),
    )
    .pipe(
      Effect.mapError((error) => new UpstreamError({ reason: error.reason._tag })),
      Effect.map((upstream) =>
        HttpServerResponse.stream(
          upstream.stream.pipe(
            Stream.catch((error) =>
              error.reason._tag === "EmptyBodyError" ? Stream.empty : Stream.fail(new UpstreamError({ reason: error.reason._tag })),
            ),
          ),
          {
            status: upstream.status,
            headers: Object.fromEntries(
              Object.entries(upstream.headers).filter(([name]) => !STRIPPED_RESPONSE_HEADERS.has(name)),
            ),
            ...(upstream.headers["content-type"] === undefined ? {} : { contentType: upstream.headers["content-type"] }),
          },
        ),
      ),
    );
};
