/** Uploads work that could not be pushed to the control plane's rescue store. */
import { Limits, RescueRef } from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { redactText, sessionSecrets, StartedSession } from "./StartedSession.ts";
import { truncate } from "./Text.ts";
import type { RescueArtifact } from "./Workspace.ts";

export class RescueError extends Schema.TaggedError<RescueError>()("RescueError", {
  message: Schema.String,
  retryable: Schema.Boolean,
}) {}

export class RescueUploader extends Context.Service<
  RescueUploader,
  { readonly upload: (artifact: RescueArtifact) => Effect.Effect<RescueRef, RescueError> }
>()("@sortie/runner/RescueUploader") {}

const ATTEMPT_TIMEOUT = "2 minutes";
const RETRY_LIMIT = 3;

const isRetryableStatus = (status: number) => status === 408 || status === 429 || status >= 500;

export const layerRescueUploader: Layer.Layer<RescueUploader, never, StartedSession | HttpClient.HttpClient> =
  Layer.effect(
    RescueUploader,
    Effect.gen(function* () {
      const session = yield* StartedSession;
      const client = yield* HttpClient.HttpClient;
      const redact = redactText(sessionSecrets(session));
      const failed = (message: string, retryable: boolean) =>
        new RescueError({ message: redact(truncate(message, 500)), retryable });

      const attempt = (artifact: RescueArtifact) =>
        client
          .execute(
            HttpClientRequest.put(session.rescueUrl).pipe(
              HttpClientRequest.setUrlParams({ kind: artifact.kind, headSha: artifact.headSha }),
              HttpClientRequest.bearerToken(session.sessionToken),
              HttpClientRequest.bodyUint8Array(artifact.data, "application/octet-stream"),
            ),
          )
          .pipe(
            Effect.mapError((error) => failed(error.message, true)),
            Effect.flatMap((response) =>
              response.status >= 200 && response.status < 300
                ? HttpClientResponse.schemaBodyJson(RescueRef)(response).pipe(
                    Effect.mapError((error) => failed(`invalid rescue response: ${error.message}`, false)),
                  )
                : Effect.fail(
                    failed(`rescue store answered ${response.status}`, isRetryableStatus(response.status)),
                  ),
            ),
            Effect.timeoutOrElse({
              duration: ATTEMPT_TIMEOUT,
              orElse: () => Effect.fail(failed("rescue upload timed out", true)),
            }),
          );

      return RescueUploader.of({
        upload: (artifact) =>
          artifact.data.length > Limits.maxRescueBytes
            ? Effect.fail(failed(`${artifact.kind} is ${artifact.data.length} bytes, over the limit`, false))
            : attempt(artifact).pipe(
                Effect.retry({
                  schedule: Schedule.exponential("1 second"),
                  times: RETRY_LIMIT,
                  while: (error) => error.retryable,
                }),
              ),
      });
    }),
  );
