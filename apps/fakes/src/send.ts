import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export interface SignedWebhook {
  readonly body: string;
  readonly headers: Record<string, string>;
}

export const postSigned = (url: string, { body, headers }: SignedWebhook) =>
  HttpClient.execute(
    HttpClientRequest.post(url).pipe(
      HttpClientRequest.bodyText(body, headers["content-type"] ?? "application/json"),
      HttpClientRequest.setHeaders(headers),
    ),
  );

/** For code that is not an effect. */
export const sendWith = (signed: Effect.Effect<SignedWebhook>, url: string): Promise<Response> =>
  Effect.gen(function* () {
    const response = yield* postSigned(url, yield* signed);
    return new Response(yield* response.text, { status: response.status, headers: response.headers });
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.runPromise);
