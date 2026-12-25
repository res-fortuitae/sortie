/**
 * One Durable Object per session, named `sessionKey(ref)`: the platform under
 * the session engine (`@sortie/session`). Its storage is the `SessionStore`,
 * the runner's hibernatable WebSocket the `RunnerChannel` (`SessionHost.ts`),
 * its alarm the engine's clock. It decides nothing.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import { environments } from "@sortie/environments";
import { Background, SessionEngine } from "@sortie/session";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { bindBoatCalls, layerBoatProvider, SandboxBindings } from "./Boat.ts";
import { engineRpc } from "./EngineRpc.ts";
import { OBJECT_ERRORS, type ObjectError, type SessionRpc } from "./Rpc.ts";
import { layerRegistries } from "./Services.ts";
import { layerSession } from "./Session.ts";
import { closeSockets, inEvent, layerRunnerChannel, layerSessionStore } from "./SessionHost.ts";
import { SettingsConfig } from "./Settings.ts";
import { layerTenantStubs } from "./Stubs.ts";
import { layerTenantDO, TenantDO } from "./TenantDO.ts";
import { layerHttpClient } from "./Upstream.ts";

const RUNNER_TAG = "runner";

export class SessionDO extends Cloudflare.DurableObject<SessionDO, SessionRpc<ObjectError>>()("SessionDO", {
  errors: OBJECT_ERRORS,
}) {}

export const layerSessionDO = SessionDO.make(
  Effect.gen(function* () {
    // ── construction phase ──
    const settings = yield* SettingsConfig;
    const state = yield* Cloudflare.DurableObjectState;
    const tenants = yield* TenantDO;
    const { calls } = yield* bindBoatCalls(environments);

    return Effect.gen(function* () {
      // ── instance phase ──
      const sockets = state.getWebSockets(RUNNER_TAG);
      const context = yield* Layer.build(
        layerSession({ settings, environments }).pipe(
          Layer.provide(
            Layer.mergeAll(
              layerSessionStore(state.storage),
              layerRunnerChannel(sockets),
              Layer.succeed(Background, { run: (effect) => inEvent(state.waitUntil(effect)) }),
              layerBoatProvider({
                calls,
                environments: new Map(environments.map((spec) => [spec.id, spec] as const)),
                boatEnvironment: settings.boat.environment,
              }),
              layerRegistries(settings),
              layerTenantStubs(tenants),
            ),
          ),
          Layer.provide(layerHttpClient),
        ),
      );
      const engine = Context.get(context, SessionEngine);

      return {
        ...engineRpc(engine),
        alarm: () => engine.alarm,

        /** The runner's control WebSocket (`/vm/<key>/ws`). */
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest;
          if (request.headers["upgrade"]?.toLowerCase() !== "websocket") {
            return HttpServerResponse.text("expected websocket upgrade", { status: 426 });
          }
          const token = /^Bearer\s+(.+)$/i.exec(request.headers["authorization"] ?? "")?.[1] ?? "";
          if ((yield* engine.authorize(token)) === null) {
            return HttpServerResponse.text("invalid session token", { status: 401 });
          }
          // One runner per session: a reconnect replaces a stale socket.
          yield* closeSockets(sockets, 4000, "replaced by a new connection");
          const [response] = yield* Cloudflare.upgrade({ tags: [RUNNER_TAG] });
          yield* engine.connected;
          return response;
        }).pipe(
          Effect.catchTag("StoreError", (error) =>
            Effect.logError("runner connection failed", error).pipe(
              Effect.as(HttpServerResponse.text("try again", { status: 503 })),
            ),
          ),
        ),

        webSocketMessage: (_socket: Cloudflare.WebSocket, message: string | ArrayBuffer) =>
          engine
            .frame(typeof message === "string" ? message : new TextDecoder().decode(message))
            // Not acknowledged: the runner sends it again.
            .pipe(Effect.catchCause((cause) => Effect.logError("runner frame failed", cause))),

        webSocketClose: (socket: Cloudflare.WebSocket, code: number, reason: string) =>
          Effect.logInfo(`runner socket closed (${code}${reason ? `: ${reason}` : ""})`).pipe(
            Effect.andThen(Effect.ignoreCause(socket.close(code, reason))),
          ),
      };
    });
  }).pipe(
    // The entry point of the object: an unusable deployment does not start.
    Effect.orDie,
    Effect.provide(SandboxBindings),
  ),
).pipe(Layer.provide(layerTenantDO));
