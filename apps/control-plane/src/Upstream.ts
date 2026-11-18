/**
 * Shared plumbing for the reverse proxies: absolute request URLs, bounded
 * body buffering and streaming an upstream `fetch` back unchanged.
 */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerRequestModule from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";

export class UpstreamError extends Data.TaggedError("UpstreamError")<{
  readonly url: string;
  readonly message: string;
}> {}

export class BodyTooLarge extends Data.TaggedError("BodyTooLarge")<{
  readonly limit: number;
}> {}

/** The absolute URL of the incoming request. */
export const requestUrl = (request: HttpServerRequest): URL => {
  const source = request.source;
  if (typeof Request !== "undefined" && source instanceof Request) return new URL(source.url);
  return Option.getOrElse(HttpServerRequestModule.toURL(request), () => new URL(request.url, "http://localhost"));
};

export const requestHeaders = (request: HttpServerRequest): Headers => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(name, value);
  }
  return headers;
};

/** Buffer the request body, refusing anything larger than `limit` bytes. */
export const readBody = (request: HttpServerRequest, limit: number): Effect.Effect<Uint8Array, BodyTooLarge> =>
  Effect.gen(function* () {
    const declared = Number(request.headers["content-length"] ?? "NaN");
    if (Number.isFinite(declared) && declared > limit) return yield* Effect.fail(new BodyTooLarge({ limit }));
    const buffer = yield* request.arrayBuffer.pipe(Effect.orElseSucceed(() => new ArrayBuffer(0)));
    if (buffer.byteLength > limit) return yield* Effect.fail(new BodyTooLarge({ limit }));
    return new Uint8Array(buffer);
  });

/** Inflate a gzip body (git may gzip request bodies). */
export const gunzip = (body: Uint8Array): Effect.Effect<Uint8Array, UpstreamError> =>
  Effect.tryPromise({
    try: async () => {
      const stream = new Blob([body as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    },
    catch: (cause) => new UpstreamError({ url: "gzip", message: String(cause) }),
  });

/** Response headers that must not be copied from a decoded upstream body. */
const STRIPPED_RESPONSE_HEADERS = ["content-length", "content-encoding", "transfer-encoding", "connection"];

/** `fetch` upstream and stream the response back as-is. */
export const forward = (url: string, init: RequestInit): Effect.Effect<HttpServerResponse.HttpServerResponse, UpstreamError> =>
  Effect.tryPromise({
    try: () => fetch(url, init),
    catch: (cause) => new UpstreamError({ url, message: String(cause) }),
  }).pipe(
    Effect.map((upstream) => {
      const headers = new Headers(upstream.headers);
      for (const name of STRIPPED_RESPONSE_HEADERS) headers.delete(name);
      return HttpServerResponse.fromWeb(
        new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers }),
      );
    }),
  );
