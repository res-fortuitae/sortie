import { Ids, Limits, layerIds, RescueRef, RescueStore, SessionKey } from "@sortie/core";
import { RescueLinks } from "@sortie/session";
import { answer, layerRescueMemory, webRequest } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { type EncryptionKey, layerPublicOrigin } from "../src/Config.ts";
import { handleRescue, layerRescueLinks, parseRescueUpload } from "../src/Rescue.ts";
import type { Sessions } from "../src/Rpc.ts";
import { layerKey, layerSessionsGranting } from "./Harness.ts";

const key = SessionKey.make("s1");
const sha = "a".repeat(40);

interface Init {
  readonly body?: Uint8Array;
  readonly token?: string;
  readonly type?: string;
  /** What the request says its length is; `null`: nothing. */
  readonly length?: number | null;
}

const call = (method: string, url: string, { body, token, type = "application/octet-stream", length = body?.byteLength ?? null }: Init = {}) =>
  answer(
    handleRescue(
      webRequest(method, url, {
        headers: {
          "content-type": type,
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(length === null ? {} : { "content-length": String(length) }),
        },
        ...(body === undefined ? {} : { body: body.slice().buffer }),
      }),
    ),
  );

const run = <A, E>(effect: Effect.Effect<A, E, EncryptionKey | Ids | RescueLinks | RescueStore | Sessions>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        layerRescueLinks.pipe(
          Layer.provide(layerPublicOrigin(Option.none())),
          Layer.provideMerge(
            Layer.mergeAll(
              layerKey,
              // The route has the limit itself.
              layerRescueMemory(Number.MAX_SAFE_INTEGER),
              layerSessionsGranting(),
              layerIds.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
            ),
          ),
        ),
      ),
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
        const ref = yield* Schema.decodeEffect(Schema.fromJsonString(RescueRef))(response.text);
        expect(ref).toMatchObject({ kind: "git-bundle", bytes: 3, headSha: sha });
        expect(ref.key).toStartWith("rescue/s1/");
        const link = yield* (yield* RescueLinks).sign(ref.key, "https://sortie.test/");
        const download = yield* call("GET", link);
        expect(new TextEncoder().encode(download.text)).toEqual(bytes);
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
        expect((yield* call("PUT", url, { body: bytes, length: Limits.maxRescueBytes + 1, token: "good" })).status).toBe(413);
        expect((yield* call("PUT", url, { body: bytes, token: "good", type: "text/plain" })).status).toBe(415);
        expect((yield* call("POST", url, { token: "good", body: bytes })).status).toBe(405);
        expect(yield* (yield* RescueStore).list(key)).toEqual([]);
      }),
    ));

  test("as much as any push may hold", () => {
    expect(Limits.maxRescueBytes).toBeGreaterThanOrEqual(Limits.maxPushBytes);
  });

  test("an upload that is not as long as it declares is not stored", () =>
    run(
      Effect.gen(function* () {
        expect((yield* call("PUT", url, { body: bytes, token: "good", length: null })).status).toBe(411);
        expect((yield* call("PUT", url, { body: bytes, token: "good", length: 2 })).status).toBe(400);
        expect((yield* call("PUT", url, { body: bytes, token: "good", length: 4 })).status).toBe(400);
        expect(yield* (yield* RescueStore).list(key)).toEqual([]);
      }),
    ));

  test("two uploads of a session are two objects", () =>
    run(
      Effect.gen(function* () {
        yield* call("PUT", url, { body: bytes, token: "good" });
        yield* call("PUT", url, { body: bytes, token: "good" });
        expect((yield* (yield* RescueStore).list(key)).length).toBe(2);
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
