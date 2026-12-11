import { NodeServices } from "@effect/platform-node";
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { gzipSync } from "node:zlib";
import { buildControlPlane } from "./build.ts";

/** Offline: no account, no credentials. Proves the update bundle builds from the working tree. */
test("the control-plane Worker bundles with its Durable Objects exported", async () => {
  const bundle = await Effect.runPromise(
    buildControlPlane({
      stack: { name: "Sortie", stage: "prod" },
      compatibility: { date: "2026-11-01", flags: ["nodejs_compat"] },
      durableObjects: ["SessionDO", "TenantDO"],
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  const entry = String(bundle.files[0].content);
  expect(entry).toContain("SessionDO");
  expect(entry).toContain("TenantDO");
  const total = bundle.files.reduce((sum, file) => sum + gzipSync(file.content).length, 0);
  console.log(`files=${bundle.files.length} gzip=${total}`);
  expect(total).toBeLessThan(10 * 1024 * 1024);
}, 120_000);
