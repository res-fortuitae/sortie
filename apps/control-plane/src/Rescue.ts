/**
 * Work that could not be pushed.
 *
 *   PUT /rescue/<sessionKey>?kind=git-bundle|patch&headSha=…   → RescueRef
 *       (session bearer, application/octet-stream)
 *   GET /rescue?t=<signed>                                      download
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  Limits,
  Ids,
  type RescueKind,
  RescueKind as RescueKindSchema,
  RescueInterrupted,
  rescueKey,
  RescueNotFound,
  type RescueObject,
  type RescueRef,
  RescueRef as RescueRefSchema,
  RescueStore,
  RescueTooLarge,
  RescueUnavailable,
  SessionKey,
} from "@sortie/core";
import { RescueLinks } from "@sortie/session";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Links from "./Links.ts";
import { EncryptionKey, PublicOrigin } from "./Config.ts";
import { Sessions } from "./Rpc.ts";
import { bodyStream, declaredLength, requestUrl } from "./Upstream.ts";

/** Uploads one session may keep. */
export const MAX_RESCUES_PER_SESSION = 50;

export const RescueBucket = Cloudflare.R2.Bucket("RescueBucket", {
  lifecycleRules: [
    { id: "expire-rescues", deleteObjectsTransition: { condition: { type: "Age", maxAge: 30 * 24 * 60 * 60 } } },
  ],
});

// ── the store ──────────────────────────────────────────────────────────────

/** `RescueStore` on an R2 bucket. */
export const layerRescueR2 = (bucket: Cloudflare.R2.ReadWriteBucketClient): Layer.Layer<RescueStore> => {
  const call = <A, E extends { readonly message: string }>(operation: string, effect: Effect.Effect<A, E, RuntimeContext>) =>
    effect.pipe(
      Effect.mapError((error) => new RescueUnavailable({ operation, message: error.message })),
      Effect.provide(RuntimeContext.phantom),
    );
  const list = (sessionKey: SessionKey) =>
    call("list", bucket.list({ prefix: `rescue/${sessionKey}/` })).pipe(
      Effect.map(({ objects }) => objects.map((object) => object.key)),
    );
  return Layer.succeed(RescueStore, {
    put: ({ sessionKey, kind, headSha, id, bytes, data }) =>
      Effect.gen(function* () {
        if (bytes > Limits.maxRescueBytes) {
          return yield* new RescueTooLarge({ bytes, maxBytes: Limits.maxRescueBytes });
        }
        const key = rescueKey(sessionKey, kind, id);
        // R2 takes a stream of known length, and nothing of one that is shorter.
        yield* bucket.put(key, data, { contentLength: bytes }).pipe(
          Effect.mapError((error) =>
            error._tag === "RescueInterrupted" ? error : new RescueUnavailable({ operation: "put", message: error.message }),
          ),
          Effect.provide(RuntimeContext.phantom),
        );
        return { kind, key, bytes, headSha };
      }),
    get: (key) =>
      call("get", bucket.get(key)).pipe(
        Effect.flatMap((object): Effect.Effect<RescueObject, RescueNotFound> =>
          object === null
            ? Effect.fail(new RescueNotFound({ key }))
            : Effect.succeed({
                bytes: object.size,
                data: Stream.mapError(
                  object.body,
                  (error) => new RescueUnavailable({ operation: "get", message: error.message }),
                ),
              }),
        ),
      ),
    list,
    removeSession: (sessionKey) =>
      list(sessionKey).pipe(
        Effect.flatMap((keys) => (keys.length === 0 ? Effect.void : call("delete", bucket.delete([...keys])))),
      ),
  });
};

export const layerRescueLinks: Layer.Layer<RescueLinks, never, EncryptionKey | PublicOrigin> = Layer.effect(
  RescueLinks,
  Effect.gen(function* () {
    const { key: encryptionKey } = yield* EncryptionKey;
    const origin = yield* PublicOrigin;
    return RescueLinks.of({
      sign: (key, arrivedOn) =>
        Effect.gen(function* () {
          const exp = (yield* Clock.currentTimeMillis) + Links.RESCUE_LINK_TTL_MS;
          const token = yield* Links.sign(Redacted.value(encryptionKey), "rescue", { key, exp });
          return `${origin.resolve(arrivedOn)}/rescue?t=${encodeURIComponent(token)}`;
        }),
    });
  }),
);

// ── routes ─────────────────────────────────────────────────────────────────

export const isRescuePath = (pathname: string): boolean => pathname === "/rescue" || pathname.startsWith("/rescue/");

export interface RescueRequest {
  readonly sessionKey: SessionKey;
  readonly kind: RescueKind;
  readonly headSha: string | null;
}

const decodeKind = Schema.decodeUnknownOption(RescueKindSchema);
const encodeRef = Schema.encodeEffect(Schema.fromJsonString(RescueRefSchema));

/** Pure: the upload a URL names. */
export const parseRescueUpload = (url: URL): RescueRequest | undefined => {
  const [, key] = /^\/rescue\/([A-Za-z0-9_-]{1,512})$/.exec(url.pathname) ?? [];
  const kind = Option.getOrUndefined(decodeKind(url.searchParams.get("kind")));
  const sha = url.searchParams.get("headSha");
  if (key === undefined || kind === undefined) return undefined;
  if (sha !== null && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return undefined;
  return { sessionKey: SessionKey.make(key), kind, headSha: sha };
};

const answer = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: { "cache-control": "no-store" } });

const upload = (request: HttpServerRequest) =>
  Effect.gen(function* () {
    const store = yield* RescueStore;
    const target = parseRescueUpload(requestUrl(request));
    if (target === undefined) return answer(400, "unknown session, kind or headSha");
    const contentType = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/octet-stream") return answer(415, "expected application/octet-stream");
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers["authorization"] ?? "")?.[1];
    if (bearer === undefined) return answer(401, "missing session token");
    const grant = yield* (yield* Sessions).get(target.sessionKey).authorize(bearer);
    if (grant === null) return answer(401, "invalid session token");
    const bytes = declaredLength(request);
    if (bytes === undefined) return answer(411, "the upload must declare its length");
    if (bytes === 0) return answer(400, "empty body");
    if (bytes > Limits.maxRescueBytes) return answer(413, `at most ${Limits.maxRescueBytes} bytes`);
    if ((yield* store.list(target.sessionKey)).length >= MAX_RESCUES_PER_SESSION) return answer(429, "too many uploads");
    const ref: RescueRef = yield* store.put({
      ...target,
      id: yield* (yield* Ids).deliveryId,
      bytes,
      data: bodyStream(request, bytes).pipe(Stream.mapError((error) => new RescueInterrupted({ reason: error._tag }))),
    });
    const json = yield* Effect.orDie(encodeRef(ref));
    return HttpServerResponse.text(json, { status: 201, contentType: "application/json" });
  });

const download = (request: HttpServerRequest) =>
  Effect.gen(function* () {
    const store = yield* RescueStore;
    const { key: encryptionKey } = yield* EncryptionKey;
    const token = requestUrl(request).searchParams.get("t") ?? "";
    const claims = yield* Links.verifyRescue(Redacted.value(encryptionKey), token);
    if (claims === undefined) return answer(403, "this link is invalid or expired");
    const { bytes, data } = yield* store.get(claims.key);
    const name = claims.key.split("/").at(-1) ?? "rescue";
    return HttpServerResponse.stream(data, {
      contentType: "application/octet-stream",
      contentLength: bytes,
      headers: {
        "content-disposition": `attachment; filename="${name}"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  });

const unavailable = answer(503, "rescue store unavailable");

export const handleRescue = (
  request: HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, EncryptionKey | Ids | RescueStore | Sessions> =>
  Effect.gen(function* () {
    const { pathname } = requestUrl(request);
    if (pathname === "/rescue") return request.method === "GET" ? yield* download(request) : answer(405, "GET only");
    return request.method === "PUT" ? yield* upload(request) : answer(405, "PUT only");
  }).pipe(
    Effect.catchTags({
      RescueNotFound: () => Effect.succeed(answer(404, "no such object (kept for 30 days)")),
      RescueTooLarge: (error) => Effect.succeed(answer(413, `at most ${error.maxBytes} bytes`)),
      RescueInterrupted: () => Effect.succeed(answer(400, "the upload is not as long as it declared")),
    }),
    Effect.catch((error) => Effect.logError("rescue failed", error).pipe(Effect.as(unavailable))),
  );
