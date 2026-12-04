import {
  IdempotencyStore,
  type InboundEvent,
  type InboundRequest,
  type Integration,
  Integrations,
  InvalidWebhook,
  makeIntegrations,
  type QueueMessage,
  type Reporter,
  SessionKey,
  type SessionStarted,
} from "@sortie/core";
import { layerIdempotencyMemory } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { dispatch } from "../src/Dispatch.ts";
import { handleWebhook, QueueUnavailable, WebhookSink } from "../src/Webhooks.ts";
import { sessionRpc } from "./Harness.ts";

const started: SessionStarted = {
  _tag: "SessionStarted",
  source: "app",
  tenantId: "t",
  externalSessionId: "s",
  requester: { id: "u" },
  task: { title: "T", body: "B" },
  hints: {},
  meta: { thread: "1" },
};
const prompted: InboundEvent = { _tag: "UserPrompted", source: "app", tenantId: "t", externalSessionId: "s", author: { id: "u" }, body: "more" };

const makeReporter = (said: Ref.Ref<ReadonlyArray<string>>): Reporter => {
  const say = (text: string) => Ref.update(said, (all) => [...all, text]);
  return { thought: say, action: say, response: say, error: say, requestAuth: ({ body }) => say(body), addLink: ({ url }) => say(url) };
};

const world = (overrides: Partial<Integration> = {}) => {
  const queued = Ref.makeUnsafe<ReadonlyArray<QueueMessage>>([]);
  const queueDown = Ref.makeUnsafe(false);
  const said = Ref.makeUnsafe<ReadonlyArray<string>>([]);
  const integration: Integration = {
    id: "app",
    decode: () => Effect.succeed([started]),
    acknowledge: () => Ref.update(said, (all) => [...all, "ack"]),
    reporter: () => makeReporter(said),
    deliveryId: (request) => request.headers.get("x-delivery") ?? undefined,
    ...overrides,
  };
  const layer = Layer.mergeAll(
    Layer.succeed(Integrations, makeIntegrations([integration])),
    layerIdempotencyMemory,
    Layer.succeed(WebhookSink, {
      send: (message) =>
        Ref.get(queueDown).pipe(
          Effect.flatMap((down) =>
            down
              ? Effect.fail(new QueueUnavailable({ message: "down" }))
              : Ref.update(queued, (all) => [...all, message]),
          ),
        ),
      later: (effect) => effect,
    }),
  );
  return {
    queued: Ref.get(queued),
    said: Ref.get(said),
    queueDown,
    run: <A, E>(effect: Effect.Effect<A, E, Integrations | IdempotencyStore | WebhookSink>) =>
      Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(TestClock.layer()))),
  };
};

const request = (delivery?: string): InboundRequest => ({
  method: "POST",
  url: new URL("https://sortie.test/hooks/app"),
  headers: new Headers(delivery === undefined ? {} : { "x-delivery": delivery }),
  body: "{}",
});
const post = (delivery?: string, id = "app") =>
  handleWebhook(id, request(delivery), "https://sortie.test").pipe(
    Effect.flatMap((response) => Effect.promise(async () => {
      const web = HttpServerResponse.toWeb(response);
      return { status: web.status, body: await web.text() };
    })),
  );

describe("webhook edge", () => {
  test("queues, acknowledges, and drops a repeated delivery", async () => {
    const { run, queued, said } = world();
    await run(
      Effect.gen(function* () {
        expect(yield* post("d1")).toEqual({ status: 200, body: '{"accepted":1}' });
        expect((yield* post("d1")).body).toContain("duplicate");
        expect((yield* post("d2")).body).toBe('{"accepted":1}');
        expect((yield* queued).length).toBe(2);
        expect(yield* said).toEqual(["ack", "ack"]);
      }),
    );
  });

  test("a delivery that could not be queued is asked for again, and then taken", async () => {
    const { run, queued, queueDown } = world();
    await run(
      Effect.gen(function* () {
        yield* TestClock.adjust("1 hour");
        yield* Ref.set(queueDown, true);
        expect((yield* post("d1")).status).toBe(503);
        yield* Ref.set(queueDown, false);
        expect((yield* post("d1")).status).toBe(200);
        expect((yield* queued).length).toBe(1);
      }),
    );
  });

  test("an integration answers challenges itself", async () => {
    const { run, queued } = world({
      respond: () => Effect.succeed({ status: 200, contentType: "text/plain", body: "challenge" }),
    });
    await run(
      Effect.gen(function* () {
        expect(yield* post()).toEqual({ status: 200, body: "challenge" });
        expect(yield* queued).toEqual([]);
      }),
    );
  });

  test("a bad signature says nothing, a malformed body says what", async () => {
    const unauthenticated = world({ decode: () => Effect.fail(new InvalidWebhook({ reason: "hmac differs at byte 3" })) });
    expect(await unauthenticated.run(post())).toEqual({ status: 401, body: '{"error":"unauthenticated"}' });
    const malformed = world({ decode: () => Effect.fail(new InvalidWebhook({ reason: "no body", code: "malformed" })) });
    expect(await malformed.run(post())).toEqual({ status: 400, body: '{"error":"no body"}' });
    expect((await world().run(post("d", "nope"))).status).toBe(404);
  });

  test("an integration that throws or hangs while acknowledging loses nothing", async () => {
    const throwing = world({
      acknowledge: () => {
        throw new Error("sync bug");
      },
    });
    expect((await throwing.run(post("d1"))).status).toBe(200);
    expect((await world({ decode: () => Effect.die(new Error("bug")) }).run(post("d1"))).status).toBe(503);
  });
});

describe("dispatch", () => {
  const key = SessionKey.make("app_-t_-s");
  const message = (event: InboundEvent): QueueMessage => ({ event, origin: "https://sortie.test" });

  test("enriches a start; a refused one is explained to the requester and not retried", async () => {
    const { run, said } = world({ enrich: (event) => Effect.succeed({ ...event, hints: { agent: "nope" } }) });
    const keys: string[] = [];
    await run(
      Effect.gen(function* () {
        yield* dispatch((name) => {
          keys.push(name);
          return sessionRpc({
            start: (event) =>
              Effect.succeed({
                _tag: "Rejected",
                code: "unknown_agent",
                message: `No agent named "${event._tag === "SessionStarted" ? event.hints.agent : ""}".`,
              }),
          });
        }, message(started));
        expect(yield* said).toEqual(['No agent named "nope".']);
        expect(keys).toEqual([key]);
      }),
    );
  });

  test("a prompt that overtook its start is retried by the queue", async () => {
    const { run } = world();
    const error = await run(
      Effect.flip(dispatch(() => sessionRpc({ prompt: () => Effect.succeed({ _tag: "UnknownSession" }) }), message(prompted))),
    );
    expect(error._tag).toBe("SessionNotStarted");
  });
});
