/** The real connector against a loopback server. */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { createServer } from "node:net";
import { ControlConnector, layerControlConnector } from "../src/ControlConnector.ts";

interface Seen {
  authorization: string | null;
  url: string;
  readonly messages: Array<string>;
  closed: PromiseWithResolvers<number>;
  message: PromiseWithResolvers<string>;
}

const serve = (
  seen: Seen,
  hooks: { readonly open?: (socket: Bun.ServerWebSocket<undefined>) => void } = {},
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request, server) {
          seen.url = request.url;
          seen.authorization = request.headers.get("authorization");
          if (seen.authorization !== "Bearer tok") return new Response("no", { status: 401 });
          return server.upgrade(request) ? undefined : new Response("not a socket", { status: 400 });
        },
        websocket: {
          open: (socket) => hooks.open?.(socket),
          message(_, text) {
            seen.messages.push(String(text));
            seen.message.resolve(String(text));
          },
          close: (_, code) => seen.closed.resolve(code),
        },
      }),
    ),
    (server) => Effect.sync(() => void server.stop(true)),
  ).pipe(Effect.map((server) => `ws://127.0.0.1:${server.port}/vm/s1/ws`));

const nothing = (): Seen => ({
  authorization: null,
  url: "",
  messages: [],
  closed: Promise.withResolvers<number>(),
  message: Promise.withResolvers<string>(),
});

const run = <A, E>(effect: Effect.Effect<A, E, ControlConnector | Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerControlConnector, TestClock.layer()))));

const connect = (url: string, token = "tok") =>
  Effect.flatMap(ControlConnector, (connector) => connector.connect(url, Redacted.make(token)));

describe("ControlConnector", () => {
  test("sends the bearer in the header only, text both ways, and closes with its scope", () =>
    run(
      Effect.gen(function* () {
        const seen = nothing();
        const url = yield* serve(seen, {
          open: (socket) => {
            socket.send("first");
            // Not a frame of the protocol.
            socket.send(new Uint8Array([1]));
            socket.send("second");
          },
        });
        const scope = yield* Scope.make();
        const connection = yield* connect(url).pipe(Scope.provide(scope));
        expect(seen.authorization).toBe("Bearer tok");
        expect(seen.url).not.toContain("tok");
        expect(yield* connection.frames.pipe(Stream.take(2), Stream.runCollect)).toEqual(["first", "second"]);
        expect(yield* connection.send("up")).toBe(true);
        expect(yield* Effect.promise(() => seen.message.promise)).toBe("up");
        yield* Scope.close(scope, Exit.void);
        expect(yield* Effect.promise(() => seen.closed.promise)).toBe(1000);
        expect(yield* connection.send("late")).toBe(false);
      }),
    ));

  test("a refused upgrade is an error", () =>
    run(
      Effect.gen(function* () {
        const seen = nothing();
        const url = yield* serve(seen);
        const error = yield* Effect.flip(connect(url, "other"));
        expect(error._tag).toBe("ControlConnectError");
        expect(error.message).not.toContain("other");
        expect(seen.authorization).toBe("Bearer other");
      }),
    ));

  test("frames end and sends fail once the server closed", () =>
    run(
      Effect.gen(function* () {
        const url = yield* serve(nothing(), { open: (socket) => socket.close(4000, "replaced") });
        const connection = yield* connect(url);
        expect(yield* connection.frames.pipe(Stream.runCollect)).toEqual([]);
        expect(yield* connection.send("x")).toBe(false);
      }),
    ));

  test("not a URL is an error", () =>
    run(
      Effect.gen(function* () {
        expect((yield* Effect.flip(connect("not a url")))._tag).toBe("ControlConnectError");
      }),
    ));

  test("a server that never answers times out, and the socket is dropped", () =>
    run(
      Effect.gen(function* () {
        const accepted = Promise.withResolvers<void>();
        const dropped = Promise.withResolvers<void>();
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<ReturnType<typeof createServer>>((resolve) => {
                const listening = createServer((socket) => {
                  socket.on("data", () => accepted.resolve());
                  socket.on("error", () => undefined);
                  socket.on("close", () => dropped.resolve());
                }).listen(0, "127.0.0.1", () => resolve(listening));
              }),
          ),
          (listening) => Effect.sync(() => void listening.close()),
        );
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        const fiber = yield* Effect.forkChild(Effect.flip(Effect.scoped(connect(`ws://127.0.0.1:${port}/`))));
        yield* Effect.promise(() => accepted.promise);
        yield* TestClock.adjust("14 seconds");
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(fiber)).toMatchObject({ message: "timed out" });
        yield* Effect.promise(() => dropped.promise);
      }),
    ));
});
