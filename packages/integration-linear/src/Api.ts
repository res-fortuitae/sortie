/**
 * Thin Linear API client: GraphQL calls and the OAuth token endpoint.
 */
import { IntegrationError } from "@sortie/core";
import type { OAuthGrant } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SOURCE } from "./Webhook.ts";

export const API_TIMEOUT = "10 seconds";
/** When Linear says it is limiting us but not for how long. */
const RATE_LIMIT_WAIT_MS = 60_000;

type FailOptions = Pick<IntegrationError, "retryable" | "retryAfterMs" | "gone">;
export const fail = (message: string, options: FailOptions = {}) =>
  new IntegrationError({ integration: SOURCE, message, ...options });

const GraphqlError = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  extensions: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        /** Linear's error type, e.g. `invalid input` (`LinearErrorType` in its SDK). */
        type: Schema.optionalKey(Schema.NullOr(Schema.String)),
        code: Schema.optionalKey(Schema.NullOr(Schema.String)),
        userError: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
});
type GraphqlError = typeof GraphqlError.Type;

const GraphqlResponse = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optionalKey(Schema.NullOr(Schema.Array(GraphqlError))),
});

type Headers = Readonly<Record<string, string | undefined>>;

const integer = (value: string | undefined): number | undefined =>
  value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;

/** `Retry-After` (seconds), else the reset (epoch ms) of whichever budget is used up. */
export const rateLimitWait = (headers: Headers, now: number): number => {
  const retryAfter = integer(headers["retry-after"]);
  if (retryAfter !== undefined) return retryAfter * 1000;
  const resets = ["requests", "complexity", "endpoint-requests"].flatMap((budget) => {
    const reset = integer(headers[`x-ratelimit-${budget}-reset`]);
    return headers[`x-ratelimit-${budget}-remaining`] === "0" && reset !== undefined ? [reset - now] : [];
  });
  return resets.length === 0 ? RATE_LIMIT_WAIT_MS : Math.max(1000, ...resets);
};

const REJECTED = new Set(["invalid input", "forbidden", "feature not accessible", "user error", "graphql error", "usage limit exceeded"]);

/** How a call that answered with an error failed. */
export const graphqlFailure = (
  status: number,
  headers: Headers,
  errors: ReadonlyArray<GraphqlError>,
  fallback: string,
  now: number,
): IntegrationError => {
  const text = errors.length === 0 ? fallback : errors.map((error) => error.message ?? "unknown error").join("; ");
  const message = `graphql: ${status === 200 ? "" : `HTTP ${status}: `}${text}`;
  const codes = errors.flatMap((error) => [error.extensions?.code, error.extensions?.type].filter((code) => typeof code === "string"));
  if (status === 429 || codes.some((code) => code.toLowerCase() === "ratelimited")) {
    return fail(message, { retryable: true, retryAfterMs: rateLimitWait(headers, now) });
  }
  if (/entity not found/i.test(text)) return fail(message, { retryable: false, gone: true });
  if (errors.some((error) => error.extensions?.userError === true) || codes.some((code) => REJECTED.has(code.toLowerCase()))) {
    return fail(message, { retryable: false });
  }
  // 401: the token may have been replaced meanwhile.
  return fail(message, { retryable: status === 401 || status < 400 || status >= 500 });
};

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

  const send = (what: string, request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      const response = yield* client.execute(request);
      return { status: response.status, headers: response.headers, text: yield* response.text };
    }).pipe(
      Effect.mapError((e) => fail(`${what}: ${e.message}`, { retryable: true })),
      Effect.timeoutOrElse({
        duration: API_TIMEOUT,
        orElse: () => Effect.fail(fail(`${what}: no answer in ${API_TIMEOUT}`, { retryable: true })),
      }),
    );

  const Body = Schema.fromJsonString(GraphqlResponse);
  const TokenBody = Schema.fromJsonString(TokenResponse);

  return {
    graphql: (token, query, variables) =>
      Effect.gen(function* () {
        const request = HttpClientRequest.post(`${base}/graphql`).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyJsonUnsafe({ query, variables: variables ?? {} }),
        );
        const { status, headers, text } = yield* send("graphql", request);
        const now = yield* Clock.currentTimeMillis;
        if (status < 200 || status >= 300) {
          const errors = Option.match(Schema.decodeUnknownOption(Body)(text), {
            onNone: () => [],
            onSome: (body) => body.errors ?? [],
          });
          return yield* graphqlFailure(status, headers, errors, text.slice(0, 500), now);
        }
        const body = yield* decode("graphql", Body)(text);
        if (body.errors && body.errors.length > 0) return yield* graphqlFailure(status, headers, body.errors, "", now);
        return body.data ?? null;
      }),

    token: (params) =>
      Effect.gen(function* () {
        const request = HttpClientRequest.post(`${base}/oauth/token`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyUrlParams(params),
        );
        const { status, headers, text } = yield* send("oauth token", request);
        const now = yield* Clock.currentTimeMillis;
        if (status < 200 || status >= 300) {
          const message = `oauth token: HTTP ${status}: ${text.slice(0, 500)}`;
          if (status === 429) return yield* fail(message, { retryable: true, retryAfterMs: rateLimitWait(headers, now) });
          return yield* fail(message, { retryable: status >= 500 });
        }
        const body = yield* decode("oauth token", TokenBody)(text);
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
