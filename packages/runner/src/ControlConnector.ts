/** One WebSocket connection to the control plane. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { Done } from "effect/Cause";

export class ControlConnectError extends Schema.TaggedError<ControlConnectError>()("ControlConnectError", {
  message: Schema.String,
}) {}

export interface ControlConnection {
  /** False when the connection is gone. */
  readonly send: (frame: string) => Effect.Effect<boolean>;
  /** Ends when the connection closes. */
  readonly frames: Stream.Stream<string>;
}

export class ControlConnector extends Context.Service<
  ControlConnector,
  {
    /** Resolves once open; closed with the scope. */
    readonly connect: (
      url: string,
      token: Redacted.Redacted<string>,
    ) => Effect.Effect<ControlConnection, ControlConnectError, Scope.Scope>;
  }
>()("@sortie/runner/ControlConnector") {}

const CONNECT_TIMEOUT = "15 seconds";

/**
 * Node's (undici) and Bun's WebSocket take `headers` in the second argument,
 * which the DOM types do not know. The bearer travels only there: a query
 * parameter would end up in request logs.
 */
type HeaderWebSocket = new (
  url: string,
  options: { readonly headers: Readonly<Record<string, string>> },
) => WebSocket;

const open = (url: string, token: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const frames = yield* Queue.unbounded<string, Done>();
    const Socket = globalThis.WebSocket as unknown as HeaderWebSocket;
    const socket = yield* Effect.acquireRelease(
      Effect.try({
        try: () => new Socket(url, { headers: { authorization: `Bearer ${Redacted.value(token)}` } }),
        catch: () => new ControlConnectError({ message: "cannot create a WebSocket" }),
      }),
      (socket) => Effect.sync(() => socket.close(1000, "runner done")).pipe(Effect.ignoreCause),
    );
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") Queue.offerUnsafe(frames, event.data);
    });
    socket.addEventListener("close", () => Queue.endUnsafe(frames));
    yield* Effect.callback<void, ControlConnectError>((resume) => {
      socket.addEventListener("open", () => resume(Effect.void));
      socket.addEventListener("close", ({ code }) =>
        resume(Effect.fail(new ControlConnectError({ message: `closed before open (${code})` }))),
      );
    });
    return {
      send: (frame) =>
        Effect.try({ try: () => socket.send(frame), catch: () => new ControlConnectError({ message: "send" }) }).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
          Effect.map((sent) => sent && socket.readyState === socket.OPEN),
        ),
      frames: Stream.fromQueue(frames),
    } satisfies ControlConnection;
  });

export const layerControlConnector: Layer.Layer<ControlConnector> = Layer.succeed(ControlConnector, {
  connect: (url, token) =>
    open(url, token).pipe(
      Effect.timeoutOrElse({
        duration: CONNECT_TIMEOUT,
        orElse: () => Effect.fail(new ControlConnectError({ message: "timed out" })),
      }),
    ),
});
