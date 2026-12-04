import { describe, expect, test } from "bun:test";
import { Limits } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { layerRescueUploader, RescueUploader } from "../src/Rescue.ts";
import type { RescueArtifact } from "../src/Workspace.ts";
import { layerStarted, settle } from "./support.ts";

const artifact: RescueArtifact = { kind: "git-bundle", headSha: "abc", data: new Uint8Array([1, 2]) };
const ref = { kind: "git-bundle", key: "rescue/k", bytes: 2, headSha: "abc" };
const ok = () => Response.json(ref);

const scenario = (responses: Array<() => Response>, seen: Array<{ url: string; auth: string | undefined }> = []) => {
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      seen.push({ url: url.toString(), auth: request.headers["authorization"] });
      return HttpClientResponse.fromWeb(request, (responses.shift() ?? ok)());
    }),
  );
  return (data: RescueArtifact = artifact) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const uploader = yield* RescueUploader;
        const fiber = yield* Effect.forkChild(Effect.result(uploader.upload(data)));
        yield* settle;
        for (const _ of [1, 2, 3]) yield* TestClock.adjust("10 seconds").pipe(Effect.andThen(settle));
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(
          layerRescueUploader.pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            Layer.provide(layerStarted()),
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
};

const status = (code: number) => () => new Response(null, { status: code });

describe("RescueUploader", () => {
  test("puts the artifact with the session bearer", async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const result = await scenario([], seen)();
    expect(result).toMatchObject({ _tag: "Success", success: ref });
    expect(seen).toEqual([
      { url: "https://worker.example/rescue/linear_s1?kind=git-bundle&headSha=abc", auth: "Bearer tok" },
    ]);
  });

  test("retries 5xx and 429", async () => {
    expect(await scenario([status(503), status(429)])()).toMatchObject({ _tag: "Success" });
  });

  test("gives up after its retries", async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const result = await scenario([status(500), status(500), status(500), status(500)], seen)();
    expect(result).toMatchObject({ _tag: "Failure", failure: { retryable: true } });
    expect(seen).toHaveLength(4);
  });

  test("a refusal and an unreadable answer are final", async () => {
    for (const answer of [status(413), () => Response.json({})]) {
      const seen: Array<{ url: string; auth: string | undefined }> = [];
      expect(await scenario([answer], seen)()).toMatchObject({ _tag: "Failure", failure: { retryable: false } });
      expect(seen).toHaveLength(1);
    }
  });

  test("an oversized artifact is not sent", async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const result = await scenario([], seen)({ ...artifact, data: new Uint8Array(Limits.maxRescueBytes + 1) });
    expect(result._tag).toBe("Failure");
    expect(seen).toHaveLength(0);
  });
});
