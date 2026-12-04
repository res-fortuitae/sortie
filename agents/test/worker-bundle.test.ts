import { NodeServices } from "@effect/platform-node";
import { WorkerBundle } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown";
import { afterAll, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agents, compileAgent } from "../index.ts";

const dir = mkdtempSync(join(tmpdir(), "sortie-agents-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Alchemy's own Worker bundler: the markdown is inlined and no Node built-in is needed. */
test("the registry runs from a Worker bundle", async () => {
  const output = await Effect.runPromise(
    WorkerBundle.pipe(
      Effect.flatMap((bundle) =>
        bundle.build({
          id: "agents",
          main: join(import.meta.dir, "worker-entry.ts"),
          compatibility: { date: "2026-11-01", flags: [] },
          entry: { kind: "external" },
          stack: { name: "test", stage: "test" },
          extraOptions: undefined,
        }),
      ),
      Effect.provide(NodeServices.layer),
    ),
  );
  for (const file of output.files) {
    const path = join(dir, file.path);
    writeFileSync(path, file.content);
    expect(String(file.content)).not.toMatch(/from\s*["']node:/);
  }
  const worker: { default: { fetch: () => Promise<Response> } } = await import(join(dir, output.files[0].path));
  const bundles = await (await worker.default.fetch()).json();
  expect(bundles).toEqual(await Effect.runPromise(Effect.forEach(agents, compileAgent)));
}, 60_000);
