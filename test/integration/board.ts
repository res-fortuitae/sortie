/** A stand-in for Board's listener: receives callbacks and serves the task's MCP endpoint. */
import {
  CallbackReceiver,
  layerCallbackLogMemory,
  layerCallbackReceiver,
  type PublicEvent,
  type SessionId,
} from "@sortie/client";
import type { HttpKey } from "@sortie/client";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export const BOARD_HOST = "board.example";
export const CALLBACK = `https://${BOARD_HOST}/sortie`;
export const MCP = `https://${BOARD_HOST}/mcp`;

export interface McpCall {
  readonly bearer: string | null;
  readonly depth: string | null;
  readonly body: string;
}

export class Board extends Context.Service<
  Board,
  {
    readonly handle: (request: Request) => Effect.Effect<Response>;
    readonly events: (sessionId: SessionId) => Effect.Effect<ReadonlyArray<PublicEvent>>;
    /** Raw callback bodies and headers, as received. */
    readonly received: Effect.Effect<ReadonlyArray<string>>;
    readonly calls: Effect.Effect<ReadonlyArray<McpCall>>;
    /** Answer the next callbacks with these. */
    readonly answerCallbacks: (...statuses: ReadonlyArray<number>) => Effect.Effect<void>;
  }
>()("test/Board") {}

export const layerBoard = (key: HttpKey): Layer.Layer<Board> =>
  Layer.effect(
    Board,
    Effect.gen(function* () {
      const receiver = yield* CallbackReceiver;
      const events = yield* Ref.make<ReadonlyArray<PublicEvent>>([]);
      const received = yield* Ref.make<ReadonlyArray<string>>([]);
      const calls = yield* Ref.make<ReadonlyArray<McpCall>>([]);
      const statuses = yield* Ref.make<ReadonlyArray<number>>([]);

      const callback = (request: Request) =>
        Effect.gen(function* () {
          const url = new URL(request.url);
          const body = yield* Effect.promise(() => request.text());
          yield* Ref.update(received, (all) => [...all, `${JSON.stringify([...request.headers])} ${body}`]);
          const status = yield* Ref.modify(statuses, ([next, ...rest]) => [next, rest] as const);
          if (status !== undefined) return new Response(null, { status });
          return yield* receiver
            .receive({ method: request.method, target: `${url.pathname}${url.search}`, headers: request.headers, body }, ({ event }) =>
              Ref.update(events, (all) => [...all, event]),
            )
            .pipe(
              Effect.as(new Response(null, { status: 204 })),
              Effect.catchTag("InvalidCallback", (error) => Effect.succeed(new Response(error.reason, { status: error.status }))),
            );
        });

      const mcp = (request: Request) =>
        Effect.gen(function* () {
          const body = yield* Effect.promise(() => request.text());
          const { headers } = request;
          yield* Ref.update(calls, (all) => [
            ...all,
            { bearer: headers.get("authorization"), depth: headers.get("x-sortie-depth"), body },
          ]);
          return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "noted" }] } });
        });

      return Board.of({
        handle: (request) => (new URL(request.url).pathname === "/mcp" ? mcp(request) : callback(request)),
        events: (sessionId) => Ref.get(events).pipe(Effect.map((all) => all.filter((event) => event.sessionId === sessionId))),
        received: Ref.get(received),
        calls: Ref.get(calls),
        answerCallbacks: (...next) => Ref.set(statuses, next),
      });
    }),
  ).pipe(Layer.provide(layerCallbackReceiver([key])), Layer.provide(layerCallbackLogMemory));
