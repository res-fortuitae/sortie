import {
  Ids,
  type InboundEvent,
  type InboundRequest,
  type Integration,
  Integrations,
  InvalidWebhook,
  layerIds,
  makeIntegrations,
  type QueueMessage,
  type Reporter,
  type SessionKey,
  sessionKey,
  type SessionStarted,
} from "@sortie/core";
import { layerIdempotencyMemory, makeMemoryStore } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { abandon, consume, DEAD_LETTER_RETRIES, MAX_RETRIES, retryDelaySeconds } from "../src/Consumer.ts";
import { dispatch } from "../src/Dispatch.ts";
import { EventSpool, makeEventSpool, MAX_INLINE_BYTES, QueuedEvent, SPOOL_TTL_MS } from "../src/EventSpool.ts";
import { makePendingStarts, PENDING_TTL_MS, PendingStarts } from "../src/PendingStarts.ts";
import { handleWebhook, QueueUnavailable, type WebhookServices, WebhookSink } from "../src/Webhooks.ts";
import { ObjectUnreachable, type SessionRpc } from "../src/Rpc.ts";
import { layerSessionsOf } from "./Harness.ts";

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
const key: SessionKey = sessionKey(started);
const encodeQueued = Schema.encodeEffect(QueuedEvent);
const prompted: InboundEvent = { _tag: "UserPrompted", source: "app", tenantId: "t", externalSessionId: "s", author: { id: "u" }, body: "more" };

const makeReporter = (said: Ref.Ref<ReadonlyArray<string>>): Reporter => {
  const say = (text: string) => Ref.update(said, (all) => [...all, text]);
  return { thought: say, action: say, response: say, error: say, requestAuth: ({ body }) => say(body), addLink: ({ url }) => say(url) };
};

const world = (overrides: Partial<Integration> = {}) => {
  const queued = Ref.makeUnsafe<ReadonlyArray<QueuedEvent>>([]);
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
    }),
    Layer.effect(PendingStarts, Effect.map(makeMemoryStore, makePendingStarts)),
    Layer.effect(
      EventSpool,
      Effect.gen(function* () {
        return makeEventSpool(yield* makeMemoryStore, yield* Ids);
      }),
    ).pipe(Layer.provide(layerIds.pipe(Layer.provide(SecureRandom.layerWebCrypto)))),
  );
  return {
    queued: Ref.get(queued),
    said: Ref.get(said),
    queueDown,
    run: <A, E>(effect: Effect.Effect<A, E, WebhookServices>) =>
      Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(TestClock.layer()))),
  };
};

const request = (delivery: string | undefined, body: string): InboundRequest => ({
  method: "POST",
  url: new URL("https://sortie.test/hooks/app"),
  headers: new Headers(delivery === undefined ? {} : { "x-delivery": delivery }),
  body,
});
const post = (delivery?: string, id = "app", body = `{"of":"${delivery}"}`) =>
  handleWebhook(id, request(delivery, body), "https://sortie.test").pipe(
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
        // Nothing in the answer: Slack would show it.
        expect(yield* post("d1")).toEqual({ status: 200, body: "" });
        expect(yield* post("d1")).toEqual({ status: 200, body: "" });
        expect((yield* post("d2")).status).toBe(200);
        expect((yield* queued).length).toBe(2);
        expect(yield* said).toEqual(["ack", "ack"]);
      }),
    );
  });

  test("a replay under another id is a repeat, and so is a re-signed retry under the same one", async () => {
    const { run, queued } = world();
    await run(
      Effect.gen(function* () {
        yield* post("d1", "app", "body");
        yield* post("forged", "app", "body");
        yield* post(undefined, "app", "body");
        yield* post("d1", "app", "body with a new timestamp");
        expect((yield* queued).length).toBe(1);
        yield* TestClock.adjust("25 hours");
        yield* post("d1", "app", "body");
        expect((yield* queued).length).toBe(2);
      }),
    );
  });

  test("acknowledged once it is queued, and known as pending by then", async () => {
    const order: Array<string> = [];
    const { run, queued, queueDown } = world({
      acknowledge: () => queued.pipe(Effect.map((all) => void order.push(`ack after ${all.length}`))),
    });
    await run(
      Effect.gen(function* () {
        yield* TestClock.adjust("1 hour");
        yield* Ref.set(queueDown, true);
        yield* post("d1");
        expect(order).toEqual([]);
        yield* Ref.set(queueDown, false);
        yield* post("d1");
        expect(order).toEqual(["ack after 1"]);
        const { find } = yield* PendingStarts;
        expect(Option.isSome(yield* find(key))).toBe(true);
        yield* TestClock.adjust(PENDING_TTL_MS);
        expect(Option.isSome(yield* find(key))).toBe(false);
      }),
    );
  });

  test("an event too large for the queue travels by reference, and arrives whole", async () => {
    const large: SessionStarted = { ...started, task: { title: "T", body: "語".repeat(60_000) } };
    const { run, queued } = world({ decode: () => Effect.succeed([large]) });
    await run(
      Effect.gen(function* () {
        expect((yield* post("d1")).status).toBe(200);
        const [sent] = yield* queued;
        const body = yield* encodeQueued(sent!);
        expect(new TextEncoder().encode(JSON.stringify(body)).byteLength).toBeLessThan(MAX_INLINE_BYTES);
        const got = yield* Ref.make<ReadonlyArray<SessionStarted>>([]);
        const sessions = layerSessionsOf(() => ({
          status: () => Effect.succeed(null),
          start: (event) =>
            Ref.update(got, (all) => [...all, event]).pipe(Effect.as({ _tag: "Rejected", code: "internal", message: "" } as const)),
        }));
        yield* consume(body).pipe(Effect.provide(sessions));
        expect(yield* Ref.get(got)).toEqual([large]);
        // A second copy finds that it was dealt with.
        yield* consume(body).pipe(Effect.provide(sessions));
        expect((yield* Ref.get(got)).length).toBe(1);
      }),
    );
  });

  test("a reference nobody came for is forgotten", async () => {
    const { run } = world();
    await run(
      Effect.gen(function* () {
        const spool = yield* EventSpool;
        const queued = yield* spool.pack({ event: { ...started, task: { title: "", body: "x".repeat(MAX_INLINE_BYTES) } }, origin: "" }, []);
        yield* TestClock.adjust(SPOOL_TTL_MS - 1);
        yield* spool.expire;
        expect(Option.isSome(yield* spool.open(queued))).toBe(true);
        yield* TestClock.adjust(1);
        yield* spool.expire;
        expect(Option.isSome(yield* spool.open(queued))).toBe(false);
      }),
    );
  });

  test("nothing to do is nothing to remember", async () => {
    const { run } = world({ decode: () => Effect.succeed([]) });
    expect(await run(post("d1"))).toEqual({ status: 200, body: "" });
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
    const down = world({ decode: () => Effect.fail(new InvalidWebhook({ reason: "lookup", code: "unavailable" })) });
    expect((await down.run(post())).status).toBe(503);
    expect((await world().run(post("d", "nope"))).status).toBe(404);
    expect((await world({ outboundOnly: true }).run(post("d"))).status).toBe(404);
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
  const message = (event: InboundEvent): QueueMessage => ({ event, origin: "https://sortie.test" });
  const to = (rpc: Partial<SessionRpc>) => Effect.provide(layerSessionsOf(() => rpc));

  test("enriches a start; a refused one is explained to the requester and not retried", async () => {
    const { run, said } = world({
      usage: "Write `agent:coder`.",
      enrich: (event) => Effect.succeed({ ...event, hints: { agent: "nope" } }),
    });
    const keys: string[] = [];
    await run(
      dispatch(message(started)).pipe(
        Effect.provide(
          layerSessionsOf((name) => {
            keys.push(name);
            return {
              status: () => Effect.succeed(null),
              start: (event) =>
                Effect.succeed({ _tag: "Rejected", code: "unknown_agent", message: `No agent named "${event.hints.agent}".` }),
            };
          }),
        ),
      ),
    );
    expect(await run(said)).toEqual(['No agent named "nope".\n\nWrite `agent:coder`.']);
    expect(keys).toEqual([key]);
  });

  const none: Partial<SessionRpc> = { prompt: () => Effect.succeed({ _tag: "UnknownSession" }), stop: () => Effect.succeed(null) };
  const stop: InboundEvent = { _tag: "StopRequested", source: "app", tenantId: "t", externalSessionId: "s" };

  test("a message to no session is dropped, and nothing is said", async () => {
    const { run, said } = world();
    await run(dispatch(message(prompted)).pipe(to(none)));
    await run(dispatch(message(stop)).pipe(to(none)));
    expect(await run(said)).toEqual([]);
  });

  test("a stop reaches its session with the event that asked", async () => {
    const { run } = world();
    const seen: Array<InboundEvent | undefined> = [];
    await run(dispatch(message(stop)).pipe(to({ stop: (event) => Effect.sync(() => (seen.push(event), null)) })));
    expect(seen).toEqual([stop]);
  });

  test("one that overtook its start is retried by the queue, until the start is refused", async () => {
    const { run } = world();
    await run(
      Effect.gen(function* () {
        yield* (yield* PendingStarts).note(key, "m1");
        expect((yield* Effect.flip(dispatch(message(prompted)).pipe(to(none))))._tag).toBe("SessionNotStarted");
        expect((yield* Effect.flip(dispatch(message(stop)).pipe(to(none))))._tag).toBe("SessionNotStarted");
        yield* dispatch(message(started)).pipe(
          to({
            status: () => Effect.succeed(null),
            start: () => Effect.succeed({ _tag: "Rejected", code: "unknown_agent", message: "no" }),
          }),
        );
        yield* dispatch(message(prompted)).pipe(to(none));
      }),
    );
  });
});

describe("the queue's retries", () => {
  test("back off, for longer than a short outage and a start that takes its time", () => {
    const delays = Array.from({ length: MAX_RETRIES }, (_, i) => retryDelaySeconds(i + 1));
    expect(delays.slice(0, 7)).toEqual([5, 10, 20, 40, 80, 120, 120]);
    const total = delays.reduce((sum, delay) => sum + delay, 0);
    expect(total).toBeGreaterThan(10 * 60);
    // A start is known as pending for as long as it is retried.
    expect(total * 1000).toBeLessThan(PENDING_TTL_MS);
    expect(DEAD_LETTER_RETRIES).toBeGreaterThan(10);
  });

  const down = layerSessionsOf(() => {
    const unreachable = Effect.fail(new ObjectUnreachable({ object: "session", method: "x" }));
    return { status: () => unreachable, start: () => unreachable, prompt: () => unreachable, stop: () => unreachable };
  });

  test("an unreachable session is tried again, and given up is told and may be sent again", async () => {
    const { run, queued, said } = world({ acknowledge: () => Effect.void });
    await run(
      Effect.gen(function* () {
        yield* post("d1");
        const body = yield* encodeQueued((yield* queued)[0]!);
        expect((yield* Effect.flip(consume(body).pipe(Effect.provide(down))))._tag).toBe("ObjectUnreachable");
        // Accepted once: a redelivery is a repeat.
        yield* post("d1");
        expect((yield* queued).length).toBe(1);
        expect(yield* said).toEqual([]);

        yield* abandon(body).pipe(Effect.provide(down));
        expect(yield* said).toEqual([expect.stringContaining("could not start this session")]);
        expect(Option.isNone(yield* (yield* PendingStarts).find(key))).toBe(true);
        yield* post("d1");
        expect((yield* queued).length).toBe(2);
      }),
    );
  });

  test("giving one start up forgets no newer one; a lost stop is told, too", async () => {
    const { run, said } = world();
    await run(
      Effect.gen(function* () {
        const pending = yield* PendingStarts;
        const spool = yield* EventSpool;
        const give = (event: InboundEvent) =>
          spool.pack({ event, origin: "" }, []).pipe(
            Effect.flatMap(encodeQueued),
            Effect.flatMap(abandon),
            Effect.provide(down),
          );
        yield* pending.note(key, "m2");
        yield* give({ ...started, messageId: "m1" });
        expect(Option.isSome(yield* pending.find(key))).toBe(true);
        yield* give({ _tag: "StopRequested", source: "app", tenantId: "t", externalSessionId: "s" });
        expect((yield* said)[1]).toContain("could not stop");
      }),
    );
  });

  test("what is not ours is dropped", async () => {
    const { run } = world();
    await run(consume({ nope: true }).pipe(Effect.provide(down)));
    await run(abandon("x").pipe(Effect.provide(down)));
  });
});

test("a repository question survives a fresh store wrapper and queue notes; it expires after 24 hours", () =>
  Effect.runPromise(Effect.gen(function* () {
    const store = yield* makeMemoryStore;
    const pending = makePendingStarts(store);
    yield* pending.waitForRepository({ event: started, origin: "https://sortie.test" });
    yield* pending.note(key, "another-delivery");
    const reopened = makePendingStarts(store);
    expect(Option.getOrThrow(yield* reopened.find(key)).repositoryRequest?.event).toEqual(started);
    yield* TestClock.adjust(24 * 60 * 60 * 1000);
    expect(Option.isNone(yield* reopened.find(key))).toBe(true);
    yield* reopened.expire;
  }).pipe(Effect.provide(TestClock.layer()))));

test("another user cannot select or cancel the original requester's repository question", async () => {
  const { run, said } = world({ id: "slack" });
  const initial = { ...started, source: "slack" };
  const seen: SessionStarted[] = [];
  const rpc = layerSessionsOf(() => ({
    status: () => Effect.succeed(null),
    start: (event) => Effect.sync(() => { seen.push(event); return { _tag: "Rejected" as const, code: "repository_not_allowed" as const, message: "not allowed" }; }),
  }));
  await run(Effect.gen(function* () {
    yield* dispatch({ event: initial, origin: "https://sortie.test" });
    yield* dispatch({ event: { ...prompted, source: "slack", author: { id: "other" }, body: "acme/app" }, origin: "https://sortie.test" });
    yield* dispatch({ event: { _tag: "StopRequested", source: "slack", tenantId: "t", externalSessionId: "s", author: { id: "other" } }, origin: "https://sortie.test" });
    expect(Option.isSome(yield* (yield* PendingStarts).find(sessionKey(initial)))).toBe(true);
  }).pipe(Effect.provide(rpc)));
  expect(seen).toEqual([]);
  expect(await run(said)).toHaveLength(1);
});
