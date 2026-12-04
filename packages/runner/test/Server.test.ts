import { StartRequestJson } from "@sortie/core";
import { makeStartRequest } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import { NodeServices } from "@effect/platform-node";
import type { Done } from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { handleRequest } from "../src/Server.ts";
import { Isolation } from "../src/Isolation.ts";
import { layerSessionHost, layerSessionLauncher, SessionLauncher } from "../src/SessionHost.ts";
import { SessionError } from "../src/Session.ts";
import { ControlConnector } from "../src/ControlConnector.ts";
import { layerAgentMemory, layerHostTest, layerProcessesFake, settle } from "./support.ts";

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
      (request, progress) =>
        Effect.gen(function* () {
          launched.push(request.sessionKey);
          yield* progress.set("agent");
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
      () => Effect.fail(new SessionError({ code: "runner_failed", message: "secret detail" })),
      Effect.gen(function* () {
        yield* call("POST", "/start", body);
        yield* settle;
        const status = yield* call("GET", "/status");
        expect(JSON.parse(status.text)).toMatchObject({ state: "failed" });
        expect(status.text).not.toContain("secret detail");
      }),
    ));

  const logs = (launch: SessionLauncher["Service"]["launch"]) =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      const logger = Logger.make(({ message }) => void lines.push(String(message)));
      yield* Effect.gen(function* () {
        yield* call("POST", "/start", body);
        yield* settle;
      }).pipe(
        Effect.provide(layerSessionHost.pipe(Layer.provide(Layer.succeed(SessionLauncher, { launch })))),
        Effect.provide(Layer.mergeAll(Logger.layer([logger]), TestClock.layer())),
      );
      return lines.join("\n");
    });

  test("why a session died is logged, without its credentials", async () => {
    const died = await Effect.runPromise(logs(() => Effect.die(new Error("boom with oauth-token"))));
    expect(died).toContain("boom with ***");
    const failed = await Effect.runPromise(
      logs(() => Effect.fail(new SessionError({ code: "runner_failed", message: "no agent" }))),
    );
    expect(failed).toContain("no agent");
  });
});

describe("the launcher", () => {
  test("a defect while a session's layers are built is reported as Failed", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const sent: Array<string> = [];
        const connector = Layer.succeed(ControlConnector, {
          connect: () =>
            Effect.gen(function* () {
              const frames = yield* Queue.unbounded<string, Done>();
              return {
                send: (text) =>
                  Effect.gen(function* () {
                    sent.push(text);
                    const seq = /"seq":(\d+)/.exec(text)?.[1];
                    if (seq !== undefined) yield* Queue.offer(frames, `{"_tag":"Ack","ack":${seq}}`);
                    return true;
                  }),
                frames: Stream.fromQueue(frames),
              };
            }),
        });
        const broken = Object.defineProperty(makeStartRequest(), "repo", {
          get: () => {
            throw new Error("no repository");
          },
        });
        const exit = yield* SessionLauncher.pipe(
          Effect.flatMap(({ launch }) => launch(broken, { set: () => Effect.void })),
          Effect.exit,
          Effect.provide(
            layerSessionLauncher.pipe(
              Layer.provide(
                Layer.mergeAll(
                  connector,
                  layerAgentMemory,
                  layerProcessesFake,
                  Layer.succeed(Isolation, { check: Effect.void }),
                  layerHostTest("/tmp"),
                  NodeServices.layer,
                  FetchHttpClient.layer,
                ),
              ),
            ),
          ),
        );
        expect(exit).toMatchObject({ _tag: "Failure" });
        expect(sent.join()).toContain('"_tag":"Failed"');
        expect(sent.join()).toContain('"code":"internal"');
      }),
    ));
});
