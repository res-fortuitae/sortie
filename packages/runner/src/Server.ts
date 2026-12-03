/**
 * The runner's HTTP surface, reached through Boat's token-gated hosted port:
 * `GET /health`, `GET /status`, `POST /start` (202; 409 when a session was
 * already started; 400 on an invalid body, whose content is never echoed).
 */
import { StartRequest } from "@sortie/core";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";
import { SessionHost } from "./SessionHost.ts";

const decodeStart = Schema.decodeUnknownEffect(StartRequest);

const start = Effect.gen(function* () {
  const request = yield* HttpServerRequest;
  const host = yield* SessionHost;
  const decoded = yield* request.json.pipe(Effect.flatMap(decodeStart));
  return yield* host.start(decoded).pipe(
    Effect.as(HttpServerResponse.jsonUnsafe({ accepted: true, sessionKey: decoded.sessionKey }, { status: 202 })),
    Effect.catch(() =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe({ error: "a session was already started on this runner" }, { status: 409 }),
      ),
    ),
  );
}).pipe(
  Effect.catch(() => Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "invalid StartRequest" }, { status: 400 }))),
);

export const handleRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest;
  const host = yield* SessionHost;
  const path = request.url.split("?")[0] ?? "";
  switch (`${request.method} ${path.replace(/^https?:\/\/[^/]+/, "")}`) {
    case "GET /health":
      return HttpServerResponse.text("ok");
    case "GET /status":
      return HttpServerResponse.jsonUnsafe(yield* host.status);
    case "POST /start":
      return yield* start;
    default:
      return HttpServerResponse.text("not found", { status: 404 });
  }
});
