/**
 * Thin Linear API client: GraphQL calls and the OAuth token endpoint.
 */
import { IntegrationError } from "@sortie/core";
import type { OAuthGrant } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";
import { SOURCE } from "./Webhook.ts";

export const fail = (message: string) => new IntegrationError({ integration: SOURCE, message });

const describe = (cause: unknown): string =>
  cause instanceof Error ? cause.message : typeof cause === "string" ? cause : String(cause);

const GraphqlResponse = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.Struct({ message: Schema.optionalKey(Schema.String) }))),
  ),
});

const readJson = (
  what: string,
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<unknown, IntegrationError> =>
  Effect.gen(function* () {
    const text = yield* response.text.pipe(Effect.mapError((e) => fail(`${what}: ${describe(e)}`)));
    if (response.status < 200 || response.status >= 300) {
      return yield* fail(`${what}: HTTP ${response.status}: ${text.slice(0, 500)}`);
    }
    return yield* Effect.try({
      try: (): unknown => JSON.parse(text),
      catch: () => fail(`${what}: response is not JSON`),
    });
  });

const decode =
  <S extends Schema.Top & { readonly DecodingServices: never }>(what: string, schema: S) =>
  (value: unknown): Effect.Effect<S["Type"], IntegrationError> =>
    Schema.decodeUnknownEffect(schema)(value).pipe(
      Effect.mapError((e) => fail(`${what}: unexpected response: ${e.message}`)),
    );

export interface LinearApi {
  /** Run a GraphQL operation; `errors` in the response become an `IntegrationError`. */
  readonly graphql: (
    token: string,
    query: string,
    variables?: Record<string, unknown>,
  ) => Effect.Effect<unknown, IntegrationError>;
  readonly token: (params: Record<string, string>) => Effect.Effect<OAuthGrant, IntegrationError>;
}

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expires_in: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  scope: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)]))),
});

export const makeApi = (client: HttpClient.HttpClient, apiUrl: string): LinearApi => {
  const base = apiUrl.replace(/\/+$/, "");
  return {
    graphql: (token, query, variables) =>
      Effect.gen(function* () {
        const request = HttpClientRequest.post(`${base}/graphql`).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyJsonUnsafe({ query, variables: variables ?? {} }),
        );
        const response = yield* client
          .execute(request)
          .pipe(Effect.mapError((e) => fail(`graphql: ${describe(e)}`)));
        const body = yield* readJson("graphql", response).pipe(Effect.flatMap(decode("graphql", GraphqlResponse)));
        if (body.errors && body.errors.length > 0) {
          return yield* fail(`graphql: ${body.errors.map((e) => e.message ?? "unknown error").join("; ")}`);
        }
        return body.data ?? null;
      }),

    token: (params) =>
      Effect.gen(function* () {
        const request = HttpClientRequest.post(`${base}/oauth/token`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyUrlParams(params),
        );
        const response = yield* client
          .execute(request)
          .pipe(Effect.mapError((e) => fail(`oauth token: ${describe(e)}`)));
        const body = yield* readJson("oauth token", response).pipe(
          Effect.flatMap(decode("oauth token", TokenResponse)),
        );
        const now = yield* Clock.currentTimeMillis;
        const scope = Array.isArray(body.scope) ? body.scope.join(",") : body.scope;
        return {
          accessToken: body.access_token,
          ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
          ...(typeof body.expires_in === "number" ? { expiresAt: now + body.expires_in * 1000 } : {}),
          ...(typeof scope === "string" ? { scope } : {}),
        } satisfies OAuthGrant;
      }),
  };
};

export const decodeData = decode;
