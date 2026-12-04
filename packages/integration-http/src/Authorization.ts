/** Server side of the `/v1` middlewares. */
import {
  ApiCaller,
  Authorization,
  type HttpKey,
  MalformedRequest,
  PayloadTooLarge,
  RequestValidation,
  Signature,
  SignatureOnce,
  Unauthenticated,
  Unavailable,
} from "@sortie/client";
import { type DurableStore, IdempotencyStore } from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SchemaIssue from "effect/SchemaIssue";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import type * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as ByteSize from "effect/ByteSize";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";

export const MAX_BODY_BYTES = 1024 * 1024;

export const storeUnavailable = (_: DurableStore.StoreError) =>
  new Unavailable({ message: "Storage is unavailable.", retryAfterSeconds: 5 });

const unauthenticated = (reason: Signature.SignatureFailure) =>
  new Unauthenticated({ message: "The request signature was not accepted.", reason });

const bodyError = (error: HttpServerError.HttpServerError) =>
  error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
    ? new PayloadTooLarge({ message: "The request body is too large.", maxBytes: MAX_BODY_BYTES })
    : unauthenticated("mismatch");

/** `originalUrl`: the path as signed, also when the API is mounted under a rewritten one. */
const requestTarget = (url: string): string => {
  const parsed = URL.parse(url, "http://localhost");
  return parsed === null ? url : Signature.targetOf(parsed);
};

export const layerAuthorization = (
  keys: ReadonlyArray<HttpKey>,
): Layer.Layer<Authorization, never, IdempotencyStore> =>
  Layer.effect(
    Authorization,
    Effect.gen(function* () {
      const store = yield* IdempotencyStore;

      /** Remembered well past the skew window, so the second use is always seen. */
      const useOnce = (verified: Signature.Verified) =>
        Effect.gen(function* () {
          const ref = { scope: `http:signature:${verified.keyId}`, key: verified.signature };
          const claim = yield* store.claim({ ...ref, bodyHash: "" });
          if (claim._tag !== "Claimed") return false;
          return yield* store.complete({ ...ref, claimId: claim.claimId }, null);
        }).pipe(
          Effect.catchTag("IdempotencyKeyReused", () => Effect.succeed(false)),
          Effect.mapError(storeUnavailable),
        );

      return Authorization.of((httpEffect, { endpoint }) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const body = yield* request.text.pipe(
            Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
            Effect.mapError(bodyError),
          );
          const parts = { method: request.method, target: requestTarget(request.originalUrl), body };
          const verified = yield* Signature.verify(keys, parts, request.headers).pipe(
            Effect.mapError((error) => unauthenticated(error.reason)),
          );
          if (Context.get(endpoint.annotations, SignatureOnce) && !(yield* useOnce(verified))) {
            return yield* unauthenticated("replayed");
          }
          return yield* Effect.provideService(httpEffect, ApiCaller, { keyId: verified.keyId });
        }),
      );
    }),
  );

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

const segment = (part: PropertyKey | { readonly key: PropertyKey }): string =>
  String(typeof part === "object" ? part.key : part);

export const layerRequestValidation: Layer.Layer<RequestValidation> = HttpApiMiddleware.layerSchemaErrorTransform(
  RequestValidation,
  (error) =>
    error.kind === "Body" || error.kind === "ResponseHeaders"
      ? Effect.fail(error)
      : Effect.fail(
          new MalformedRequest({
            message: "The request does not match the API.",
            paths: formatIssues(error.cause.issue).issues.map((issue) =>
              [error.kind.toLowerCase(), ...(issue.path ?? []).map(segment)].join("."),
            ),
          }),
        ),
);
