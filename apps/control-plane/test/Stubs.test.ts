import { encodeRpcError, makeRpcErrorReviver } from "alchemy/Rpc";
import { DurableStore } from "@sortie/core";
import type { SessionEngine } from "@sortie/session";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { engineRpc } from "../src/EngineRpc.ts";
import { MalformedCall, OBJECT_ERRORS, ObjectUnreachable, Tenants } from "../src/Rpc.ts";
import { layerTenantStubs, sessionCalls, toCallError } from "../src/Stubs.ts";

const storeError = new DurableStore.StoreError({ operation: "get", key: "k", message: "overloaded" });
const unused = () => Effect.die(new Error("unused"));
const engine = (overrides: Partial<SessionEngine["Service"]>): SessionEngine["Service"] => ({
  start: unused,
  prompt: unused,
  stop: unused(),
  requestStop: unused,
  resume: unused(),
  view: unused(),
  events: unused,
  authorize: unused,
  audit: unused,
  connected: unused(),
  frame: unused,
  alarm: Effect.void,
  ...overrides,
});
const prompt = { _tag: "UserPrompted", source: "http", tenantId: "t", externalSessionId: "s", author: { id: "u" }, body: "b" } as const;

describe("a Durable Object's failures", () => {
  test("declared ones cross the boundary as what they are", () => {
    const revive = makeRpcErrorReviver(OBJECT_ERRORS);
    for (const error of [storeError, new MalformedCall({ method: "prompt" })]) {
      const revived = toCallError("session", "status")(revive(structuredClone(encodeRpcError(error))));
      expect(revived).toEqual(error);
      expect(revived.constructor).toBe(error.constructor);
    }
  });

  test("anything else is one that could not be reached, and says nothing of what was sent", async () => {
    const transport = Object.assign(new Error('RPC call to "authorize" failed: bearer-secret'), { _tag: "RpcCallError" });
    const calls = sessionCalls(() => engineRpc(engine({ authorize: () => Effect.fail(storeError) })));
    expect(await Effect.runPromise(Effect.flip(calls.authorize("bearer-secret")))).toBe(storeError);
    const unreachable = toCallError("session", "authorize")(transport);
    expect(unreachable).toEqual(new ObjectUnreachable({ object: "session", method: "authorize" }));
    expect(JSON.stringify(unreachable)).not.toContain("bearer-secret");
  });

  test("the namespace is not touched before a call is made", async () => {
    const touched: Array<string> = [];
    const tenants = await Effect.runPromise(
      Tenants.pipe(
        Effect.provide(
          layerTenantStubs({
            getByName: (name) => {
              touched.push(name);
              throw new Error("plan time");
            },
          }),
        ),
      ),
    );
    const call = tenants.get("linear", "t").status();
    expect(touched).toEqual([]);
    expect(Exit.hasDies(await Effect.runPromiseExit(call))).toBe(true);
    expect(touched).toEqual(["linear_-t"]);
  });
});

describe("the engine over RPC", () => {
  test("a store failure stays typed, a bug a bug", async () => {
    const failing = engineRpc(engine({ view: Effect.fail(storeError), resume: Effect.die(new TypeError("bug")) }));
    expect(await Effect.runPromise(Effect.flip(failing.status()))).toBe(storeError);
    expect(Exit.hasDies(await Effect.runPromiseExit(failing.resume()))).toBe(true);
  });

  test("credentials are decoded, and refused without being quoted", async () => {
    const given: Array<unknown> = [];
    const rpc = engineRpc(
      engine({ prompt: (_event, credentials) => Effect.sync(() => (given.push(credentials), { _tag: "UnknownSession" } as const)) }),
    );
    await Effect.runPromise(rpc.prompt(prompt, { board: { bearer: "b" } }));
    expect(JSON.stringify(given)).toContain("board");
    const refused = await Effect.runPromise(Effect.flip(rpc.prompt(prompt, { board: { bearer: "", url: "http://secret" } })));
    expect(refused).toEqual(new MalformedCall({ method: "prompt" }));
  });

  test("a stop carries the event that asked, when there is one", async () => {
    const asked: Array<unknown> = [];
    const rpc = engineRpc(
      engine({ stop: Effect.sync(() => (asked.push("stop"), null)), requestStop: (event) => Effect.sync(() => (asked.push(event), null)) }),
    );
    const event = { _tag: "StopRequested", source: "s", tenantId: "t", externalSessionId: "x" } as const;
    await Effect.runPromise(rpc.stop());
    await Effect.runPromise(rpc.stop(event));
    expect(asked).toEqual(["stop", event]);
  });
});

