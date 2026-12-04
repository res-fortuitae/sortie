/** The platform of one session: its object's storage, alarm and runner sockets. */
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { ACK_TAG, type CommandFrame, ControlCommand, RunnerChannel, SessionStore } from "@sortie/core";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { RuntimeContext as Runtime } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { kvOver, storageCall, storeOver } from "./Kv.ts";

type State = Cloudflare.DurableObjectState["Service"];

/** What is used of a Durable Object's storage. */
export type SessionStorage = Pick<
  State["storage"],
  "get" | "list" | "transaction" | "deleteAll" | "getAlarm" | "setAlarm" | "deleteAlarm"
>;

/** What is used of one of its sockets. */
export interface RunnerSocket {
  readonly send: (text: string) => Effect.Effect<void, never, RuntimeContext>;
  readonly close: (code: number, reason: string) => Effect.Effect<void, never, RuntimeContext>;
}

/** The sockets that are open. */
export type RunnerSockets = Effect.Effect<ReadonlyArray<RunnerSocket>, never, RuntimeContext>;

/** Runtime calls are only made inside the object's own events. */
export const inEvent = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A, E> =>
  Effect.provide(effect, Runtime.phantom);

export const layerSessionStore = (storage: SessionStorage): Layer.Layer<SessionStore> =>
  Layer.succeed(SessionStore, {
    ...storeOver(kvOver(storage)),
    removeAll: storageCall("removeAll", "*", storage.deleteAll()),
    setAlarm: (at) =>
      storageCall(
        "setAlarm",
        "alarm",
        Effect.gen(function* () {
          const current = yield* storage.getAlarm();
          if (at === current) return;
          // "Now" may be said as 0, which workerd refuses.
          yield* at === null ? storage.deleteAlarm() : storage.setAlarm(Math.max(1, at));
        }),
      ),
    getAlarm: storageCall("getAlarm", "alarm", storage.getAlarm()).pipe(Effect.map(Option.fromNullishOr)),
  });

const encodeCommand = Schema.encodeSync(ControlCommand);

/** A socket may be closed already, and workerd throws then. */
const closed = <A>(effect: Effect.Effect<A>) =>
  effect.pipe(
    Effect.as(true),
    Effect.catchDefect(() => Effect.succeed(false)),
  );

export const closeSockets = (sockets: RunnerSockets, code: number, reason: string): Effect.Effect<void> =>
  inEvent(sockets).pipe(
    Effect.flatMap(Effect.forEach((socket) => closed(inEvent(Effect.suspend(() => socket.close(code, reason)))), { discard: true })),
  );

export const layerRunnerChannel = (sockets: RunnerSockets): Layer.Layer<RunnerChannel> => {
  const broadcast = (text: string) =>
    inEvent(sockets).pipe(
      Effect.flatMap(Effect.forEach((socket) => closed(inEvent(Effect.suspend(() => socket.send(text)))))),
      Effect.map((sent) => sent.some((ok) => ok)),
    );
  return Layer.succeed(RunnerChannel, {
    send: ({ seq, command }: CommandFrame) => broadcast(JSON.stringify({ ...encodeCommand(command), seq })),
    ack: (seq) => Effect.asVoid(broadcast(JSON.stringify({ _tag: ACK_TAG, ack: seq }))),
    connected: Effect.map(inEvent(sockets), (open) => open.length > 0),
    close: (reason) => closeSockets(sockets, 1000, reason),
  });
};
