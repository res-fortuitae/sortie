/** The one way out to GitHub: timed, classified, decoded. */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { GitHubSettings } from "./Config.ts";
import { GitHubError, responseError } from "./Errors.ts";

export const GITHUB_API_VERSION = "2026-03-10";
export const GITHUB_API_TIMEOUT = "10 seconds";

const ErrorBody = Schema.fromJsonString(Schema.Struct({ message: Schema.String }));

export interface Transport {
  /** The body of a 2xx answer. */
  readonly send: (operation: string, request: HttpClientRequest.HttpClientRequest) => Effect.Effect<string, GitHubError>;
  readonly call: <T>(
    operation: string,
    codec: Schema.ConstraintCodec<T, unknown>,
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<T, GitHubError>;
}

export const makeTransport = (settings: Pick<GitHubSettings, "appSlug">): Effect.Effect<Transport, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;

    const send: Transport["send"] = (operation, request) =>
      Effect.gen(function* () {
        const response = yield* client.execute(
          request.pipe(
            HttpClientRequest.setHeaders({
              "User-Agent": `sortie-github-app/${settings.appSlug}`,
              "X-GitHub-Api-Version": GITHUB_API_VERSION,
            }),
          ),
        );
        return { response, text: yield* response.text };
      }).pipe(
        Effect.mapError((cause) => new GitHubError({ operation, kind: "transport", message: `request failed: ${cause.message}` })),
        Effect.timeoutOrElse({
          duration: GITHUB_API_TIMEOUT,
          orElse: () => Effect.fail(new GitHubError({ operation, kind: "timeout", message: `no answer in ${GITHUB_API_TIMEOUT}` })),
        }),
        Effect.flatMap(({ response, text }) =>
          Effect.gen(function* () {
            if (response.status >= 200 && response.status < 300) return text;
            const message = Option.match(Schema.decodeUnknownOption(ErrorBody)(text), {
              onNone: () => text.slice(0, 300),
              onSome: (body) => body.message,
            });
            return yield* responseError(operation, response, message, yield* Clock.currentTimeMillis);
          }),
        ),
      );

    return {
      send,
      call: (operation, codec, request) =>
        send(operation, request).pipe(
          Effect.flatMap((text) =>
            Schema.decodeUnknownEffect(Schema.fromJsonString(codec))(text).pipe(
              Effect.mapError(
                (cause) =>
                  new GitHubError({ operation, kind: "unexpected_response", message: `unexpected response shape: ${cause.message}` }),
              ),
            ),
          ),
        ),
    };
  });

export const trimSlash = (url: string) => url.replace(/\/+$/, "");

export const repoPath = (repo: { readonly owner: string; readonly name: string }) =>
  `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;

export const authorized = (bearer: string) => (request: HttpClientRequest.HttpClientRequest) =>
  request.pipe(
    HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    HttpClientRequest.bearerToken(bearer),
  );
