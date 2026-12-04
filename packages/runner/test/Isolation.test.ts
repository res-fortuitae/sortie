import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import { Host } from "../src/Host.ts";
import { Isolation, layerIsolation } from "../src/Isolation.ts";
import { Processes } from "../src/Processes.ts";
import { awaitTooling } from "../src/Sandbox.ts";

const runCheck = (worksFrom: number) =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const processes = Layer.succeed(Processes, {
      run: () =>
        Ref.updateAndGet(attempts, (n) => n + 1).pipe(
          Effect.map((n) => ({ exitCode: n >= worksFrom ? 0 : 1, stdout: "", stderr: "" })),
        ),
    });
    const host = Layer.succeed(Host, {
      env: {},
      pluginsDir: "/plugins",
      claudeConfigDir: "/claude",
      claudeExecutable: Option.none(),
    });
    const fiber = yield* Isolation.pipe(
      Effect.flatMap((isolation) => isolation.check),
      Effect.result,
      Effect.provide(layerIsolation.pipe(Layer.provide(Layer.merge(processes, host)))),
      Effect.forkChild,
    );
    yield* TestClock.adjust("1 minute");
    const result = yield* Fiber.join(fiber);
    return { tag: result._tag, attempts: yield* Ref.get(attempts) };
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

test("isolation that becomes available while the VM hydrates passes", async () => {
  expect(await runCheck(4)).toEqual({ tag: "Success", attempts: 4 });
});

test("isolation that never works fails in bounded time", async () => {
  expect(await runCheck(Number.POSITIVE_INFINITY)).toEqual({ tag: "Failure", attempts: 16 });
});

test("the runner's start waits for its programs", () => {
  const sh = (programs: ReadonlyArray<string>) => Bun.spawn(["sh", "-c", `${awaitTooling(programs)}; echo started`], { stdout: "pipe" });
  expect(new Response(sh(["sh"]).stdout).text()).resolves.toBe("started\n");
  const file = `/tmp/sortie-tool-${process.pid}`;
  const waiting = sh([file]);
  return Bun.sleep(100)
    .then(() => Bun.$`printf '#!/bin/sh\n' > ${file} && chmod +x ${file}`.quiet())
    .then(() => new Response(waiting.stdout).text())
    .then((text) => expect(text).toBe("started\n"))
    .finally(() => Bun.$`rm -f ${file}`.quiet());
});
