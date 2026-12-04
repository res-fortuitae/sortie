/**
 * One Durable Object per session, named `sessionKey(ref)`: the platform under
 * the session engine (`@sortie/session`). Its storage is the `SessionStore`,
 * the runner's hibernatable WebSocket the `RunnerChannel`, its alarm the
 * engine's clock. It decides nothing.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  ACK_TAG,
  type CommandFrame,
  ControlCommand,
  DurableStore,
  loadSettings,
  RunnerChannel,
  SessionStore,
} from "@sortie/core";
import { environments } from "@sortie/environments";
import { Background, SessionEngine } from "@sortie/session";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { bindBoatCalls, layerBoatProvider, SandboxBindings } from "./Boat.ts";
import { engineRpc } from "./EngineRpc.ts";
import { kvOver, storeOver } from "./Kv.ts";
import { layerRegistries } from "./Services.ts";
import { layerSession } from "./Session.ts";
import { tenantLookup } from "./Stubs.ts";
import TenantDO from "./TenantDO.ts";
import { layerHttpClient } from "./Upstream.ts";

const RUNNER_TAG = "runner";
type State = Cloudflare.DurableObjectState["Service"];

const encodeCommand = Schema.encodeSync(ControlCommand);

/** Runtime calls are only made inside this object's own events. */
const inEvent = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A, E> =>
  Effect.provide(effect, RuntimeContext.phantom);

const layerStore = (state: State): Layer.Layer<SessionStore> => {
  const failure = (operation: string) => (defect: unknown) =>
    Effect.fail(new DurableStore.StoreError({ operation, key: "alarm", message: String(defect) }));
  return Layer.succeed(SessionStore, {
    ...storeOver(kvOver(state.storage)),
    removeAll: inEvent(state.storage.deleteAll()).pipe(Effect.catchDefect(failure("removeAll"))),
    setAlarm: (at) =>
      inEvent(
        Effect.gen(function* () {
          const current = yield* state.storage.getAlarm();
          if (at === current) return;
          // "Now" may be said as 0, which workerd refuses.
          yield* at === null ? state.storage.deleteAlarm() : state.storage.setAlarm(Math.max(1, at));
        }),
      ).pipe(Effect.catchDefect(failure("setAlarm"))),
    getAlarm: inEvent(state.storage.getAlarm()).pipe(
      Effect.map(Option.fromNullishOr),
      Effect.catchDefect(failure("getAlarm")),
    ),
  });
};

const sockets = (state: State) => inEvent(state.getWebSockets(RUNNER_TAG));

const closeSockets = (state: State, code: number, reason: string) =>
  sockets(state).pipe(
    Effect.flatMap(Effect.forEach((socket) => Effect.ignoreCause(socket.close(code, reason)), { discard: true })),
  );

const layerChannel = (state: State): Layer.Layer<RunnerChannel> => {
  /** A socket may be closed already, and workerd throws then. */
  const broadcast = (text: string) =>
    sockets(state).pipe(
      Effect.flatMap(
        Effect.forEach((socket) =>
          Effect.suspend(() => socket.send(text)).pipe(Effect.as(true), Effect.catchCause(() => Effect.succeed(false))),
        ),
      ),
      Effect.map((sent) => sent.some((ok) => ok)),
    );
  return Layer.succeed(RunnerChannel, {
    send: ({ seq, command }: CommandFrame) => broadcast(JSON.stringify({ ...encodeCommand(command), seq })),
    ack: (seq) => Effect.asVoid(broadcast(JSON.stringify({ _tag: ACK_TAG, ack: seq }))),
    connected: Effect.map(sockets(state), (open) => open.length > 0),
    close: (reason) => closeSockets(state, 1000, reason),
  });
};

export default class SessionDO extends Cloudflare.DurableObject<SessionDO>()(
  "SessionDO",
  Effect.gen(function* () {
    // ── construction phase ──
    const settings = yield* loadSettings;
    const state = yield* Cloudflare.DurableObjectState;
    const tenants = tenantLookup(yield* TenantDO);
    const calls = yield* bindBoatCalls(environments);

    return Effect.gen(function* () {
      // ── instance phase ──
      const context = yield* Layer.build(
        layerSession({ settings, environments, tenants }).pipe(
          Layer.provide(
            Layer.mergeAll(
              layerStore(state),
              layerChannel(state),
              Layer.succeed(Background, { run: (effect) => inEvent(state.waitUntil(effect)) }),
              layerBoatProvider({
                calls,
                environments: new Map(environments.map((spec) => [spec.id, spec] as const)),
                boatEnvironment: settings.boat.environment,
              }),
              layerRegistries,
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
          yield* closeSockets(state, 4000, "replaced by a new connection");
          const [response] = yield* Cloudflare.upgrade({ tags: [RUNNER_TAG] });
          yield* engine.connected;
          return response;
        }).pipe(Effect.orDie),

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
  }).pipe(Effect.provide(SandboxBindings)),
) {}
