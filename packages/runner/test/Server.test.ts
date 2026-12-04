import { StartRequestJson } from "@sortie/core";
import { makeStartRequest } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { handleRequest } from "../src/Server.ts";
import { layerSessionHost, SessionLauncher } from "../src/SessionHost.ts";
import { SessionProgress } from "../src/Session.ts";
import { settle } from "./support.ts";

const body = Schema.encodeSync(StartRequestJson)(makeStartRequest());

const call = (method: string, path: string, payload?: string) =>
  handleRequest.pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(new Request(`http://vm${path}`, { method, ...(payload ? { body: payload } : {}) })),
    ),
    Effect.map((response) => HttpServerResponse.toWeb(response)),
    // The request's own scope ends with the response.
    Effect.scoped,
    Effect.flatMap((response) => Effect.promise(async () => ({ status: response.status, text: await response.text() }))),
  );

const scenario = <A, E>(
  launch: SessionLauncher["Service"]["launch"],
  effect: Effect.Effect<A, E, import("../src/SessionHost.ts").SessionHost>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        layerSessionHost.pipe(
          Layer.provide(Layer.succeed(SessionLauncher, { launch })),
          Layer.provideMerge(TestClock.layer()),
        ),
      ),
    ),
  );

describe("server", () => {
  test("one session per process; it outlives the request; status follows", async () => {
    const gate = Effect.runSync(Deferred.make<void>());
    const launched: Array<string> = [];
    await scenario(
      (request) =>
        Effect.gen(function* () {
          launched.push(request.sessionKey);
          yield* (yield* SessionProgress).set("agent");
          yield* Deferred.await(gate);
        }),
      Effect.gen(function* () {
        expect((yield* call("GET", "/health")).text).toBe("ok");
        expect(JSON.parse((yield* call("GET", "/status")).text)).toEqual({ state: "idle" });
        expect((yield* call("POST", "/start", body)).status).toBe(202);
        yield* settle;
        expect((yield* call("POST", "/start", body)).status).toBe(409);
        expect(launched).toEqual(["linear_s1"]);
        expect(JSON.parse((yield* call("GET", "/status")).text)).toMatchObject({ state: "running", phase: "agent" });
        yield* Deferred.succeed(gate, undefined);
        yield* settle;
        expect(JSON.parse((yield* call("GET", "/status")).text)).toMatchObject({ state: "finished" });
      }),
    );
  });

  test("an invalid body is refused without echoing it, and does not start", () =>
    scenario(
      () => Effect.never,
      Effect.gen(function* () {
        for (const payload of ["not json", JSON.stringify({ sessionToken: "leak-me" })]) {
          const response = yield* call("POST", "/start", payload);
          expect(response.status).toBe(400);
          expect(response.text).not.toContain("leak-me");
        }
        expect((yield* call("GET", "/nope")).status).toBe(404);
        expect((yield* call("POST", "/start", body)).status).toBe(202);
      }),
    ));

  test("a failed session is failed; its error is not exposed", () =>
    scenario(
      () => Effect.fail("secret detail"),
      Effect.gen(function* () {
        yield* call("POST", "/start", body);
        yield* settle;
        const status = yield* call("GET", "/status");
        expect(JSON.parse(status.text)).toMatchObject({ state: "failed" });
        expect(status.text).not.toContain("secret detail");
      }),
    ));
});
