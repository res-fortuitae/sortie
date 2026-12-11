import { PktLine } from "@sortie/core";
import { describe, expect, test } from "bun:test";
import { answer, webRequest } from "@sortie/testing";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { handleGit } from "../src/GitProxy.ts";
import { ObjectUnreachable, type ProxyGrant, type Sessions, Tenants } from "../src/Rpc.ts";
import type { BranchLeaseStore } from "../src/BranchLeases.ts";
import { layerGitHubAppOf, layerGitHubOf, layerLeases, layerSessionsGranting, layerSessionsOf, layerTenantsMemory } from "./Harness.ts";

const encoder = new TextEncoder();
const OLD = "1".repeat(40);
const commands = (ref: string) => `${PktLine.pktLine(`${OLD} ${"2".repeat(40)} ${ref}\0report-status\n`)}0000`;
const MINE = commands("refs/heads/agent/eng-1");
const MiB = new Uint8Array(1024 * 1024).fill(7);

interface Received {
  readonly url: string;
  readonly authorization: string;
  readonly encoding: string | undefined;
  readonly bytes: number;
  readonly start: string;
}

interface Options {
  readonly sessions?: Layer.Layer<Sessions>;
  readonly leases?: Layer.Layer<BranchLeaseStore>;
  readonly status?: number;
  readonly linked?: boolean;
}

/** One request; what came of it, and what GitHub got. */
const git = (path: string, init: { readonly method?: string; readonly body?: BodyInit; readonly headers?: Record<string, string> } = {}, options: Options = {}) =>
  Effect.gen(function* () {
    const received = yield* Ref.make<ReadonlyArray<Received>>([]);
    const refused = yield* Ref.make<ReadonlyArray<string>>([]);
    const upstream = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) =>
        Effect.gen(function* () {
          const body = request.body;
          const parts: Array<Uint8Array> = [];
          if (body._tag === "Uint8Array") parts.push(body.body);
          if (body._tag === "Stream") {
            yield* Stream.runForEach(body.stream, (part) => Effect.sync(() => void parts.push(part))).pipe(
              Effect.mapError(
                (cause) => new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) }),
              ),
            );
          }
          yield* Ref.update(received, (all) => [
            ...all,
            {
              url: url.toString(),
              authorization: atob((request.headers["authorization"] ?? "").replace("Basic ", "")),
              encoding: request.headers["content-encoding"],
              bytes: parts.reduce((sum, part) => sum + part.length, 0),
              start: new TextDecoder().decode(parts[0]?.subarray(0, 200)),
            },
          ]);
          return HttpClientResponse.fromWeb(request, new Response("from github", { status: options.status ?? 200 }));
        }),
      ),
    );
    const services = Layer.mergeAll(
      options.sessions ?? layerSessionsGranting(),
      options.leases ?? layerLeases(),
      layerTenantsMemory,
      layerGitHubOf(),
      layerGitHubAppOf(refused),
      upstream,
    );
    return yield* Effect.gen(function* () {
      if (options.linked) {
        yield* (yield* Tenants).get("linear", "t1").saveGitHub("u1", {
          grant: { accessToken: "ghu_user" },
          identity: { id: 1, login: "o", noreplyEmail: "e" },
        });
      }
      const response = yield* answer(
        handleGit(
          webRequest(init.method ?? "POST", `https://sortie.test/git/s1/${path}`, {
            headers: { authorization: `Basic ${btoa("x:good")}`, ...init.headers },
            ...(init.body === undefined ? {} : { body: init.body, duplex: "half" }),
          }),
        ),
      );
      return { ...response, received: yield* Ref.get(received), refused: yield* Ref.get(refused) };
    }).pipe(Effect.provide(services));
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

const PUSH = "acme/app.git/git-receive-pack";

describe("the git proxy", () => {
  test("forwards a push to the session's branch, as the app or as the linked user", async () => {
    const pushed = await git(PUSH, { body: `${MINE}PACK` });
    expect(pushed).toMatchObject({ status: 200, text: "from github" });
    expect(pushed.received).toMatchObject([
      { url: "https://github.test/acme/app.git/git-receive-pack", authorization: "x-access-token:ghs_app", start: `${MINE}PACK` },
    ]);
    const linked = await git(PUSH, { body: `${MINE}PACK` }, { linked: true });
    expect(linked.received[0]?.authorization).toBe("x-access-token:ghu_user");
  });

  test("an agent that may not push cannot, though it may fetch", async () => {
    const sessions = layerSessionsGranting({ push: false } satisfies Partial<ProxyGrant>);
    const refused = await git(PUSH, { body: `${MINE}PACK` }, { sessions });
    expect(refused.status).toBe(403);
    expect(refused.received).toEqual([]);
    expect((await git(PUSH, { body: "0000" }, { sessions })).status).toBe(403);
    expect((await git("acme/app.git/git-upload-pack", { body: "0000" }, { sessions })).status).toBe(200);
  });

  test("a wrong bearer or another repository reaches nothing", async () => {
    const wrong = await git(PUSH, { body: MINE, headers: { authorization: `Basic ${btoa("x:bad")}` } });
    expect([wrong.status, wrong.received]).toEqual([401, []]);
    const other = await git("evil/app.git/git-receive-pack", { body: MINE });
    expect([other.status, other.received]).toEqual([403, []]);
  });

  test("a push is streamed: its commands are inspected, however they arrive", async () => {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const byte of encoder.encode(MINE)) controller.enqueue(Uint8Array.of(byte));
        for (let i = 0; i < 3; i++) controller.enqueue(MiB);
        controller.close();
      },
    });
    const pushed = await git(PUSH, { body });
    expect(pushed.received[0]?.bytes).toBe(MINE.length + 3 * MiB.length);
  });

  test("a gzipped one is inspected inflated and sent on that way", async () => {
    const pushed = await git(PUSH, { body: Bun.gzipSync(encoder.encode(`${MINE}PACK`)), headers: { "content-encoding": "gzip" } });
    expect(pushed.received).toMatchObject([{ encoding: undefined, start: `${MINE}PACK` }]);
    const forbidden = Bun.gzipSync(encoder.encode(`${commands("refs/heads/main")}PACK`));
    const refused = await git(PUSH, { body: forbidden, headers: { "content-encoding": "gzip" } });
    expect([refused.status, refused.received]).toEqual([200, []]);
    expect(refused.text).toContain("ng refs/heads/main");
    expect((await git(PUSH, { body: "not gzip", headers: { "content-encoding": "gzip" } })).status).toBe(400);
  });

  test("a lone flush is answered here; one with something behind it is not a question", async () => {
    const probe = await git(PUSH, { body: "0000" });
    expect([probe.status, probe.received]).toEqual([200, []]);
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encoder.encode("0000"));
        controller.enqueue(encoder.encode("PACK"));
        controller.close();
      },
    });
    const sneaky = await git(PUSH, { body });
    expect([sneaky.status, sneaky.received]).toEqual([403, []]);
  });

  test("more than the limit is refused, declared or not; a body that breaks off is told apart", async () => {
    const declared = await git(PUSH, { body: MINE, headers: { "content-length": String(200 * MiB.length) } });
    expect([declared.status, declared.received]).toEqual([413, []]);
    let left = 100;
    const endless = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(encoder.encode(MINE)),
      pull: (controller) => (left-- > 0 ? controller.enqueue(MiB) : controller.close()),
    });
    const undeclared = await git(PUSH, { body: endless });
    expect([undeclared.status, undeclared.received]).toEqual([413, []]);
    const cut = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(encoder.encode(MINE)),
      pull: (controller) => controller.error(new Error("cut")),
    });
    const broken = await git(PUSH, { body: cut });
    expect([broken.status, broken.received]).toEqual([400, []]);
  });

  test("a token GitHub refuses is not used again", async () => {
    const refused = await git("acme/app.git/info/refs?service=git-upload-pack", { method: "GET" }, { status: 401 });
    expect(refused.status).toBe(401);
    expect(refused.refused).toEqual(["ghs_app"]);
    expect((await git("acme/app.git/info/refs?service=git-upload-pack", { method: "GET" })).refused).toEqual([]);
  });

  test("a session that cannot be reached is not a bad bearer", async () => {
    const sessions = layerSessionsOf(() => ({
      authorize: () => Effect.fail(new ObjectUnreachable({ object: "session", method: "authorize" })),
    }));
    expect((await git(PUSH, { body: MINE }, { sessions })).status).toBe(502);
  });
});
