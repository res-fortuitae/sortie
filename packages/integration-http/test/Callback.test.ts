import { describe, expect, test } from "bun:test";
import { CallbackReceiver, type CallbackRequest, layerCallbackLogMemory, layerCallbackReceiver, Signature } from "@sortie/client";
import {
  type HttpKey,
  type HttpSettings,
  IntegrationError,
  layerEventOutbox,
  EventOutbox,
  type SessionEvent,
  SessionEventBody,
  sessionKey,
} from "@sortie/core";
import { layerIdsTest, layerSessionStoreMemory } from "@sortie/testing";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpIntegration, isWanted, layerHttp, parseRetryAfter } from "../src/index.ts";
import { K1, K2, NOW } from "./Harness.ts";

const ref = { source: "http", tenantId: "owner", externalSessionId: "ses_1" };
const URL_WITH_TOKEN = "https://board.example/sortie?_token=abc#fragment";
const context = (meta: Record<string, string> = { callbackUrl: URL_WITH_TOKEN }) => ({ ...ref, meta });
const settings = (overrides: Partial<HttpSettings> = {}): HttpSettings => ({
  keys: [K1],
  callbackHosts: ["board.example"],
  ...overrides,
});

const event = (seq: number, body: SessionEventBody = { _tag: "Message", text: `m${seq}` }): SessionEvent => ({
  sessionKey: sessionKey(ref),
  seq,
  at: NOW,
  body,
  metadata: { boardTaskId: "t1" },
});

const handoff = {
  outcome: "completed",
  agent: "reviewer",
  summary: "done",
  repo: { owner: "acme", name: "api", baseBranch: "main" },
  branch: "agent/x",
  headSha: null,
  commits: 0,
  pushed: false,
  pullRequest: null,
  rescue: null,
  structured: { ok: true },
  cost: { usd: 0.5, turns: 2, estimated: true },
  durationSeconds: 3,
  vms: 1,
  error: null,
};

interface Sent {
  readonly request: CallbackRequest;
  readonly url: string;
  readonly redirect: string | undefined;
}

/** The receiver's endpoint: records each request, answers what `answer` says. */
const run = <A, E>(
  effect: (sent: Ref.Ref<ReadonlyArray<Sent>>) => Effect.Effect<A, E, HttpIntegration | CallbackReceiver>,
  answer: (n: number) => Effect.Effect<Response> = () => Effect.succeed(new Response(null, { status: 204 })),
  options: { readonly settings?: HttpSettings; readonly receiverKeys?: ReadonlyArray<HttpKey> } = {},
): Promise<A> =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const sent = yield* Ref.make<ReadonlyArray<Sent>>([]);
    const client = HttpClient.make((request, url, _signal, fiber) =>
      Effect.gen(function* () {
        const init = fiber.context.pipe((ctx) => Option.fromUndefinedOr(ctx.mapUnsafe.get(FetchHttpClient.RequestInit.key)));
        const web = yield* Effect.orDie(HttpClientRequest.toWeb(request));
        const body = yield* Effect.promise(() => web.text());
        const all = yield* Ref.updateAndGet(sent, (previous) => [
          ...previous,
          {
            request: { method: web.method, target: Signature.targetOf(url), headers: web.headers, body },
            url: url.toString(),
            redirect: Option.isSome(init) ? JSON.stringify(init.value) : undefined,
          },
        ]);
        return HttpClientResponse.fromWeb(request, yield* answer(all.length));
      }),
    );
    const layer = Layer.merge(
      layerHttp(options.settings ?? settings()).pipe(
        Layer.provide([Layer.succeed(HttpClient.HttpClient, client), layerIdsTest]),
      ),
      layerCallbackReceiver(options.receiverKeys ?? [K1]).pipe(Layer.provide(layerCallbackLogMemory)),
    );
    return yield* effect(sent).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(TestClock.layer()), Effect.scoped, Effect.runPromise);

const deliver = (value: SessionEvent, meta?: Record<string, string>) =>
  Effect.gen(function* () {
    const integration = yield* HttpIntegration;
    if (integration.deliver === undefined) return yield* Effect.die("no deliver");
    yield* integration.deliver(value, context(meta));
  });

const answers = (status: number, headers: Record<string, string> = {}) => () =>
  Effect.succeed(new Response(null, { status, headers }));

describe("deliver", () => {
  test("posts the signed envelope, which the client verifies", () =>
    run((sent) =>
      Effect.gen(function* () {
        const receiver = yield* CallbackReceiver;
        yield* deliver(event(7));
        const [only] = yield* Ref.get(sent);
        if (only === undefined) return yield* Effect.die("nothing sent");
        expect(only.url).toBe("https://board.example/sortie?_token=abc");
        expect(only.redirect).toBe('{"redirect":"manual"}');
        expect(JSON.parse(only.request.body)).toEqual({
          sessionId: "ses_1",
          seq: 7,
          at: "2026-12-03T10:00:00.000Z",
          type: "message",
          metadata: { boardTaskId: "t1" },
          data: { text: "m7" },
        });
        expect(only.request.headers.get("x-sortie-delivery")).toBe("dlv_00000001");
        expect(only.request.headers.get("x-sortie-event-seq")).toBe("7");
        expect(only.request.headers.get("x-sortie-key-id")).toBe("k1");
        const seen = yield* Ref.make(0);
        const receipt = yield* receiver.receive(only.request, ({ event }) => Ref.set(seen, event.seq));
        expect([receipt, yield* Ref.get(seen)]).toEqual(["processed", 7]);
      }),
    ));

  test("no callback, no request; an unlisted or private host, no request either", () =>
    run((sent) =>
      Effect.gen(function* () {
        yield* deliver(event(1), {});
        for (const callbackUrl of ["https://evil.example/x", "http://board.example/x", "https://127.0.0.1/x"]) {
          const error = yield* Effect.flip(deliver(event(1), { callbackUrl }));
          expect(error).toMatchObject({ _tag: "IntegrationError", retryable: false });
        }
        expect(yield* Ref.get(sent)).toEqual([]);
      }),
    ));

  test("410 ends deliveries", () =>
    run(
      () =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(deliver(event(1)))).toMatchObject({ gone: true, retryable: false });
        }),
      answers(410),
    ));

  test("a redirect is a failure and is not followed", () =>
    run(
      (sent) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(deliver(event(1)));
          expect(error).toMatchObject({ message: "callback: HTTP 302", retryable: true });
          expect(yield* Ref.get(sent)).toHaveLength(1);
        }),
      answers(302, { location: "http://169.254.169.254/" }),
    ));

  test("Retry-After is passed on", () =>
    run(
      () =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(deliver(event(1)))).toMatchObject({ retryable: true, retryAfterMs: 120_000 });
        }),
      answers(429, { "retry-after": "120" }),
    ));

  test("a silent receiver times out, and the error holds no url", () => {
    const called = Deferred.makeUnsafe<void>();
    return run(
      () =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.flip(deliver(event(1))));
          yield* Deferred.await(called);
          yield* TestClock.adjust(Duration.seconds(10));
          const error = yield* Fiber.join(fiber);
          expect(error).toMatchObject({ message: "callback: timed out", retryable: true });
          expect(JSON.stringify(error)).not.toContain("_token");
        }),
      () => Effect.andThen(Deferred.succeed(called, undefined), Effect.never),
    );
  });

  test("the first key signs; a receiver with both accepts either", () =>
    run(
      (sent) =>
        Effect.gen(function* () {
          const receiver = yield* CallbackReceiver;
          yield* deliver(event(1));
          const [only] = yield* Ref.get(sent);
          if (only === undefined) return yield* Effect.die("nothing sent");
          expect(only.request.headers.get("x-sortie-key-id")).toBe("k2");
          expect(yield* receiver.receive(only.request, () => Effect.void)).toBe("processed");
        }),
      undefined,
      { settings: settings({ keys: [K2, K1] }), receiverKeys: [K1, K2] },
    ));

  test("the filter never hides the end of a turn or session", async () => {
    const only = JSON.stringify(["link"]);
    expect(isWanted(event(1), only)).toBe(false);
    expect(isWanted(event(1, { _tag: "Link", label: "PR", url: "https://x.test" }), only)).toBe(true);
    expect(isWanted(event(1), JSON.stringify(["*"]))).toBe(true);
    expect(isWanted(event(1), undefined)).toBe(true);
    await run((sent) =>
      Effect.gen(function* () {
        const meta = { callbackUrl: URL_WITH_TOKEN, callbackEvents: only };
        yield* deliver(event(1), meta);
        expect(yield* Ref.get(sent)).toEqual([]);
        const body = yield* Schema.decodeUnknownEffect(SessionEventBody)({ _tag: "Completed", handoff });
        yield* deliver(event(2, body), meta);
        const [done] = yield* Ref.get(sent);
        expect(JSON.parse(done?.request.body ?? "{}")).toMatchObject({ type: "session.completed", data: { handoff } });
      }),
    );
  });

  test("retry-after forms", () => {
    expect(parseRetryAfter(undefined, NOW)).toBeUndefined();
    expect(parseRetryAfter("soon", NOW)).toBeUndefined();
    expect(parseRetryAfter("Thu, 03 Dec 2026 10:00:30 GMT", NOW)).toBe(30_000);
    expect(parseRetryAfter("Thu, 03 Dec 2026 09:00:00 GMT", NOW)).toBe(0);
    expect(parseRetryAfter("999999999", NOW)).toBe(3_600_000);
  });

  test("through the outbox: retried after the pause, in order, once for the handler", () =>
    run(
      (sent) =>
        Effect.gen(function* () {
          const outbox = yield* EventOutbox;
          const receiver = yield* CallbackReceiver;
          yield* outbox.append({ sessionKey: sessionKey(ref), body: { _tag: "Message", text: "a" } });
          yield* outbox.append({ sessionKey: sessionKey(ref), body: { _tag: "Message", text: "b" } });
          const drain = Effect.gen(function* () {
            for (;;) {
              const next = yield* outbox.next;
              if (Option.isNone(next)) return;
              const { event: head } = next.value;
              yield* deliver(head).pipe(
                Effect.andThen(outbox.delivered(head.seq)),
                Effect.catchTag("IntegrationError", (error: IntegrationError) =>
                  outbox.failed(head.seq, {
                    message: error.message,
                    retryable: error.retryable ?? true,
                    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
                  }),
                ),
              );
            }
          });
          yield* drain;
          expect(yield* Ref.get(sent)).toHaveLength(1);
          yield* TestClock.adjust(Duration.seconds(59));
          yield* drain;
          expect(yield* Ref.get(sent)).toHaveLength(1);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* drain;
          const requests = (yield* Ref.get(sent)).map(({ request }) => request);
          expect(requests.map((request) => request.headers.get("x-sortie-event-seq"))).toEqual(["1", "1", "2"]);
          // The first attempt had reached the receiver after all.
          const receipts = yield* Effect.forEach(requests, (request) => receiver.receive(request, () => Effect.void));
          expect(receipts).toEqual(["processed", "duplicate", "processed"]);
        }).pipe(Effect.provide(layerEventOutbox.pipe(Layer.provide(layerSessionStoreMemory)))),
      (n) => Effect.succeed(new Response(null, n === 1 ? { status: 503, headers: { "retry-after": "60" } } : {})),
    ));
});

test("there is no webhook and no unsequenced report", () =>
  run(() =>
    Effect.gen(function* () {
      const integration = yield* HttpIntegration;
      const request = { method: "POST", url: new URL("https://w.test/hooks/http"), headers: new Headers(), body: "{}" };
      expect(yield* Effect.flip(integration.decode(request))).toMatchObject({ code: "malformed" });
      expect(yield* Effect.flip(integration.reporter(context()).response("x"))).toMatchObject({ retryable: false });
    }),
  ));
