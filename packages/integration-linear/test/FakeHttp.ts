import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

export interface Captured {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type Handler = (request: Captured) => Response | Promise<Response>;

const bodyText = (request: HttpClientRequest.HttpClientRequest): string =>
  request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";

/** An in-memory HttpClient that records every request and answers with `handler`. */
export const fakeHttp = (handler: Handler) => {
  const requests: Array<Captured> = [];
  const client = HttpClient.make((request, url) =>
    Effect.promise(async () => {
      const captured: Captured = {
        method: request.method,
        url: url.toString(),
        headers: request.headers,
        body: bodyText(request),
      };
      requests.push(captured);
      return HttpClientResponse.fromWeb(request, await handler(captured));
    }),
  );
  return { requests, layer: Layer.succeed(HttpClient.HttpClient)(client) };
};

export const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
