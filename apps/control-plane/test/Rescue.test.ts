import { Limits, RescueRef, RescueStore, SessionKey } from "@sortie/core";
import { RescueLinks } from "@sortie/session";
import { layerRescueMemory } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { handleRescue, layerRescueLinks, parseRescueUpload } from "../src/Rescue.ts";
import { sessionRpc } from "./Harness.ts";

const encryptionKey = Redacted.make("k");
const key = SessionKey.make("s1");
const sha = "a".repeat(40);

const call = (method: string, url: string, init: { readonly body?: Uint8Array; readonly token?: string; readonly type?: string } = {}) =>
  handleRescue(
    {
      encryptionKey,
      sessions: () =>
        sessionRpc({
          authorize: (token) =>
            Effect.succeed(
              token === "good"
                ? {
                    sessionKey: key,
                    source: "http",
                    tenantId: "t",
                    requesterId: "u",
                    agent: "coder",
                    repo: { owner: "o", name: "r" },
                    branch: "b",
                    push: true,
                    costUsd: 0,
                    maxBudgetUsd: 1,
                    mcp: {},
                    depth: 0,
                  }
                : null,
            ),
        }),
    },
    HttpServerRequest.fromWeb(
      new Request(url, {
        method,
        headers: {
          "content-type": init.type ?? "application/octet-stream",
          ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
        },
        ...(init.body === undefined ? {} : { body: init.body.slice().buffer }),
      }),
    ),
  ).pipe(Effect.map(HttpServerResponse.toWeb));

const run = <A, E>(effect: Effect.Effect<A, E, RescueStore | RescueLinks>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Layer.mergeAll(layerRescueMemory(), layerRescueLinks(encryptionKey, Option.none()))),
      Effect.provide(TestClock.layer()),
    ),
  );
const url = `https://sortie.test/rescue/s1?kind=git-bundle&headSha=${sha}`;
const bytes = new Uint8Array([1, 2, 3]);

describe("rescue routes", () => {
  test("an upload is stored and can be fetched through a signed link, for a day", () =>
    run(
      Effect.gen(function* () {
        const response = yield* call("PUT", url, { body: bytes, token: "good" });
        expect(response.status).toBe(201);
        const ref = yield* Effect.promise(() => response.json()).pipe(Effect.flatMap(Schema.decodeUnknownEffect(RescueRef)));
        expect(ref).toMatchObject({ kind: "git-bundle", bytes: 3, headSha: sha });
        expect(ref.key).toStartWith("rescue/s1/");
        const link = yield* (yield* RescueLinks).sign(ref.key, "https://sortie.test/");
        const download = yield* call("GET", link);
        expect(new Uint8Array(yield* Effect.promise(() => download.arrayBuffer()))).toEqual(bytes);
        expect(download.headers.get("content-disposition")).toContain("attachment");
        expect((yield* call("GET", `${link}x`)).status).toBe(403);
        yield* TestClock.adjust("25 hours");
        expect((yield* call("GET", link)).status).toBe(403);
      }),
    ));

  test("only the session's bearer, within the cap", () =>
    run(
      Effect.gen(function* () {
        expect((yield* call("PUT", url, { body: bytes })).status).toBe(401);
        expect((yield* call("PUT", url, { body: bytes, token: "bad" })).status).toBe(401);
        expect((yield* call("PUT", url, { body: new Uint8Array(), token: "good" })).status).toBe(400);
        expect((yield* call("PUT", url, { body: new Uint8Array(Limits.maxRescueBytes + 1), token: "good" })).status).toBe(413);
        expect((yield* call("PUT", url, { body: bytes, token: "good", type: "text/plain" })).status).toBe(415);
        expect((yield* call("POST", url, { token: "good", body: bytes })).status).toBe(405);
        expect(yield* (yield* RescueStore).list(key)).toEqual([]);
      }),
    ));

  test("parses only well-formed uploads", () => {
    const parse = (path: string) => parseRescueUpload(new URL(path, "https://x"));
    expect(parse(`/rescue/s1?kind=patch`)).toEqual({ sessionKey: key, kind: "patch", headSha: null });
    expect(parse("/rescue/s1?kind=zip")).toBeUndefined();
    expect(parse("/rescue/s1/../s2?kind=patch")).toMatchObject({ sessionKey: "s2" });
    expect(parse("/rescue/a/b?kind=patch")).toBeUndefined();
    expect(parse("/rescue/s1?kind=patch&headSha=zz")).toBeUndefined();
  });
});
