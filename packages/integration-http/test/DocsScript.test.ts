/** `sortie-api.sh`, as printed in the docs, against the server. */
import { expect, test } from "bun:test";
import { IdempotencyStore } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { K1, run, TestGateway, TestServer } from "./Harness.ts";
import * as Redacted from "effect/Redacted";

const DOC = new URL("../../../docs/connecting/http-api.md", import.meta.url);

const script = Effect.promise(() => Bun.file(DOC).text()).pipe(
  Effect.map((text) => /```bash\n(#!\/usr\/bin\/env bash\n# sortie-api\.sh[\s\S]*?)```/.exec(text)?.[1] ?? ""),
);

test("the documented script signs what the server accepts", () =>
  run(
    Effect.gen(function* () {
      const server = yield* TestServer;
      const gateway = yield* TestGateway;
      const services = yield* Effect.context<TestServer | IdempotencyStore>();
      // The script stamps its requests with the machine's clock.
      yield* TestClock.setTime(Date.now());
      const listener = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => Effect.runPromiseWith(services)(server.fetch(request)) }),
        ),
        (listening) => Effect.promise(() => listening.stop(true)),
      );
      const bash = yield* script;
      expect(bash).not.toBe("");
      const call = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
        Effect.promise(async () => {
          const child = Bun.spawn(["bash", "-c", bash, "sortie-api.sh", ...args], {
            env: {
              ...process.env,
              SORTIE_URL: `http://127.0.0.1:${listener.port}`,
              SORTIE_KEY_ID: K1.id,
              SORTIE_KEY_SECRET: Redacted.value(K1.secret),
              ...env,
            },
            stderr: "inherit",
          });
          return JSON.parse(await new Response(child.stdout).text()) as Record<string, unknown>;
        });
      expect(yield* call(["GET", "/v1/agents"])).toHaveProperty("agents");
      const body = JSON.stringify({ agent: "reviewer", prompt: "Summarise\nthis." });
      const created = yield* call(["POST", "/v1/sessions", body], { IDEMPOTENCY_KEY: "try-1" });
      expect(created).toMatchObject({ status: "queued", agent: "reviewer" });
      expect(yield* Ref.get(gateway.creates)).toHaveLength(1);
      const session = `/v1/sessions/${String(created["sessionId"])}`;
      expect(yield* call(["GET", `${session}/events?after=0&limit=100`])).toHaveProperty("events");
      expect(yield* call(["POST", `${session}/messages`, JSON.stringify({ text: "x", messageId: "m2" })])).toHaveProperty("status");
      expect(yield* call(["POST", `${session}/stop`])).toMatchObject({ status: "stopping" });
      expect(yield* call(["GET", session], { SORTIE_KEY_SECRET: "wrong" })).toMatchObject({ reason: "mismatch" });
    }),
  ));
