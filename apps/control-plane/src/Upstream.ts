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

/** The sender broke off. */
export class BodyUnreadable extends Data.TaggedError("BodyUnreadable")<{}> {}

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

/** The length a request declares, if it does. */
export const declaredLength = (request: HttpServerRequest): number | undefined => {
  const header = request.headers["content-length"];
  return header !== undefined && /^\d+$/.test(header) ? Number(header) : undefined;
};

/** The request body, refused as soon as it is larger than `limit` bytes. */
export const readBody = (
  request: HttpServerRequest,
  limit: number,
): Effect.Effect<Uint8Array, BodyTooLarge | BodyUnreadable> => {
  if ((declaredLength(request) ?? 0) > limit) return Effect.fail(new BodyTooLarge({ limit }));
  return request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(limit)),
    Effect.mapError((error) =>
      error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
        ? new BodyTooLarge({ limit })
        : new BodyUnreadable(),
    ),
    Effect.filterOrFail(
      (buffer) => buffer.byteLength <= limit,
      () => new BodyTooLarge({ limit }),
    ),
    Effect.map((buffer) => new Uint8Array(buffer)),
  );
};

/** {@link readBody} as text. */
export const readText = (request: HttpServerRequest, limit: number) =>
  readBody(request, limit).pipe(Effect.map((body) => new TextDecoder().decode(body)));

export const MAX_FORM_BYTES = 16 * 1024;

/** A submitted form. */
export const readForm = (request: HttpServerRequest) =>
  readText(request, MAX_FORM_BYTES).pipe(Effect.map((body) => new URLSearchParams(body)));

/** Fails once more than `limit` bytes went through. */
export const limitBytes =
  (limit: number) =>
  <E>(stream: Stream.Stream<Uint8Array, E>): Stream.Stream<Uint8Array, E | BodyTooLarge> =>
    stream.pipe(
      Stream.mapAccumEffect(
        () => 0,
        (seen, part) =>
          seen + part.length > limit
            ? Effect.fail(new BodyTooLarge({ limit }))
            : Effect.succeed([seen + part.length, [part]] as const),
      ),
    );

/** The request body as it arrives, at most `limit` bytes of it. */
export const bodyStream = (
  request: HttpServerRequest,
  limit: number,
): Stream.Stream<Uint8Array, BodyTooLarge | BodyUnreadable> =>
  (declaredLength(request) ?? 0) > limit
    ? Stream.fail(new BodyTooLarge({ limit }))
    : request.stream.pipe(
        Stream.mapError(() => new BodyUnreadable()),
        limitBytes(limit),
      );

export const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  parts.reduce((offset, part) => {
    out.set(part, offset);
    return offset + part.length;
  }, 0);
  return out;
};

/** Inflate a gzip body (git may gzip request bodies) to at most `limit` bytes. */
export const gunzip =
  (limit: number) =>
  <E>(body: Stream.Stream<Uint8Array, E>): Stream.Stream<Uint8Array, BodyTooLarge | BodyUnreadable> =>
    Stream.fromReadableStream({
      evaluate: () =>
        Stream.toReadableStream(Stream.map(body, (part) => part.slice())).pipeThrough(new DecompressionStream("gzip")),
      onError: () => new BodyUnreadable(),
    }).pipe(limitBytes(limit));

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
  /** A stream is sent as it arrives. */
  readonly body?: Uint8Array | Stream.Stream<Uint8Array, BodyTooLarge | BodyUnreadable> | undefined;
}

/** Until the upstream's answer begins; a large upload, or a long answer of a model, comes first. */
export const FORWARD_TIMEOUT = "10 minutes";

const withBody = (request: HttpClientRequest.HttpClientRequest, body: Forwarded["body"], contentType: string) =>
  body === undefined
    ? request
    : body instanceof Uint8Array
      ? HttpClientRequest.bodyUint8Array(request, body, contentType)
      : HttpClientRequest.bodyStream(request, body, { contentType });

/** Send upstream and stream the answer back as it is (through `tap`, which may only look). */
export const forward = (
  { method, url, headers, body }: Forwarded,
  tap: (
    answer: Stream.Stream<Uint8Array, UpstreamError>,
  ) => Stream.Stream<Uint8Array, UpstreamError> = (answer) => answer,
): Effect.Effect<HttpServerResponse.HttpServerResponse, UpstreamError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.make(method)(url, { headers });
    const upstream = yield* client
      .execute(withBody(request, body, headers.get("content-type") ?? "application/octet-stream"))
      .pipe(
        Effect.mapError((error) => new UpstreamError({ reason: error.reason._tag })),
        Effect.timeoutOrElse({
          duration: FORWARD_TIMEOUT,
          orElse: () => Effect.fail(new UpstreamError({ reason: "timeout" })),
        }),
      );
    const answer = upstream.stream.pipe(
      Stream.catch((error) =>
        error.reason._tag === "EmptyBodyError"
          ? Stream.empty
          : Stream.fail(new UpstreamError({ reason: error.reason._tag })),
      ),
    );
    return HttpServerResponse.stream(tap(answer), {
      status: upstream.status,
      headers: Object.fromEntries(
        Object.entries(upstream.headers).filter(([name]) => !STRIPPED_RESPONSE_HEADERS.has(name)),
      ),
      ...(upstream.headers["content-type"] === undefined ? {} : { contentType: upstream.headers["content-type"] }),
    });
  });
