/**
 * Updates the live control-plane Worker's code without Alchemy's plan, state or any env file.
 *
 *   plan    read-only: checks the live deployment, builds the bundle locally (no network write)
 *   upload  uploads the bundle as a NEW VERSION that takes no traffic, then checks it is the live one plus new code
 *   deploy  gives a verified uploaded version 100% of traffic
 *
 * Needs only CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and SORTIE_WORKER_SCRIPT in the process environment.
 * A version upload carries no script-level settings, no Durable Object migration and, by `inherit`, every live
 * binding by name: no secret value is read, sent or printed. See README.md.
 */
import { Credentials, CredentialsFromEnv } from "@distilled.cloud/cloudflare/Credentials";
import * as workers from "@distilled.cloud/cloudflare/workers";
import { NodeServices } from "@effect/platform-node";
import { contentTypeForModule } from "@alchemy.run/cloudflare/Workers/WorkerProvider";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { buildControlPlane } from "./build.ts";
import {
  assertLatestIsLive,
  assertLatestForDeploy,
  bindingDifference,
  bindingShapes,
  inheritAll,
  liveDurableObjects,
  plainTextValue,
  sameCompatibility,
  sameDurableObjects,
  soleLiveVersion,
} from "./guards.ts";

const need = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set in the process environment`);
  return value;
};
const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
};
const say = (value: unknown) => console.log(JSON.stringify(value, null, 2));

const program = Effect.gen(function* () {
  const mode = process.argv[2] ?? "plan";
  if (!["plan", "upload", "deploy"].includes(mode)) throw new Error("usage: run.ts plan|upload|deploy [--out dir] [--version id --base id]");
  const accountId = need("CLOUDFLARE_ACCOUNT_ID");
  const scriptName = need("SORTIE_WORKER_SCRIPT");
  // Fail on a missing credential before any request, without reading it.
  yield* yield* Credentials;

  // ── what is live ──
  const { deployments } = yield* workers.listScriptDeployments({ accountId, scriptName });
  const liveId = soleLiveVersion(deployments);
  const versions = yield* workers.listScriptVersions({ accountId, scriptName });
  const latestId = versions.items?.[0]?.id ?? undefined;
  const live = yield* workers.getScriptVersion({ accountId, scriptName, versionId: liveId });
  const liveShapes = bindingShapes(live.resources.bindings);
  const runtime = live.resources.scriptRuntime;
  const liveClasses = liveDurableObjects(runtime?.exports as never);
  const liveCompat = { date: runtime?.compatibilityDate, flags: runtime?.compatibilityFlags };
  if (liveCompat.date == null) throw new Error("the live version has no compatibility date");

  /** The new version, compared with the live one on everything an update must not move. */
  const verify = Effect.fn(function* (versionId: string) {
    const next = yield* workers.getScriptVersion({ accountId, scriptName, versionId });
    const problems = [
      ...bindingDifference(liveShapes, bindingShapes(next.resources.bindings)).map((d) => `binding ${d}`),
      ...(sameDurableObjects(liveClasses, liveDurableObjects(next.resources.scriptRuntime?.exports as never)) ? [] : ["Durable Object exports differ"]),
      ...(sameCompatibility(liveCompat, {
        date: next.resources.scriptRuntime?.compatibilityDate,
        flags: next.resources.scriptRuntime?.compatibilityFlags,
      })
        ? []
        : ["compatibility date or flags differ"]),
      ...(next.resources.scriptRuntime?.migrationTag === runtime?.migrationTag ? [] : ["Durable Object migration tag differs"]),
    ];
    if (problems.length > 0) throw new Error(`version ${versionId} is not the live version plus new code:\n${problems.join("\n")}`);
    return next;
  });

  if (mode === "deploy") {
    const version = flag("version");
    const base = flag("base");
    if (version === undefined || base === undefined) throw new Error("deploy needs --version <uploaded id> --base <live id>");
    if (base !== liveId) throw new Error("the live version is not the --base this was planned against");
    assertLatestForDeploy(latestId, liveId, version, process.argv.includes("--rollback"));
    yield* verify(version);
    const deployment = yield* workers.createScriptDeployment({
      accountId,
      scriptName,
      strategy: "percentage",
      versions: [{ versionId: version, percentage: 100 }],
      annotations: { workersMessage: "Sortie control-plane code update" },
    });
    say({ deployed: version, deploymentId: deployment.id, rollback: `deploy --rollback --version ${liveId} --base ${version}` });
    return;
  }

  // ── guards for anything that uploads: inherit resolves against the LATEST upload ──
  assertLatestIsLive(latestId, liveId);

  // ── build, exactly as Alchemy's Worker source does (see test/integration/workerd.test.ts) ──
  const stack = { name: plainTextValue(live.resources.bindings, "ALCHEMY_STACK_NAME"), stage: plainTextValue(live.resources.bindings, "ALCHEMY_STAGE") };
  const bundle = yield* buildControlPlane({
    stack,
    compatibility: { date: liveCompat.date, flags: liveCompat.flags ?? [] },
    durableObjects: Object.keys(liveClasses),
  });
  const out = flag("out");
  if (out !== undefined) {
    for (const file of bundle.files) {
      mkdirSync(dirname(join(out, file.path)), { recursive: true });
      writeFileSync(join(out, file.path), file.content);
    }
  }
  const sizes = bundle.files.map((file) => ({ path: file.path, bytes: Buffer.byteLength(file.content), gzipBytes: gzipSync(file.content).length }));
  const summary = {
    mode,
    liveVersion: liveId,
    bindings: liveShapes.length,
    durableObjects: Object.keys(liveClasses),
    compatibility: liveCompat,
    bundleHash: bundle.hash,
    files: sizes.length,
    totalBytes: sizes.reduce((sum, file) => sum + file.bytes, 0),
    totalGzipBytes: sizes.reduce((sum, file) => sum + file.gzipBytes, 0),
  };
  if (mode === "plan") return say({ ...summary, largest: [...sizes].sort((a, b) => b.bytes - a.bytes).slice(0, 5) });

  // ── upload a version that takes no traffic ──
  const created = yield* workers.createScriptVersion({
    accountId,
    scriptName,
    bindingsInherit: "strict",
    metadata: {
      mainModule: bundle.files[0].path,
      bindings: inheritAll(liveShapes),
      ...(liveCompat.date == null ? {} : { compatibilityDate: liveCompat.date }),
      ...(liveCompat.flags == null ? {} : { compatibilityFlags: [...liveCompat.flags] }),
      exports: liveClasses,
      annotations: { workersMessage: `Sortie control-plane code update ${createHash("sha256").update(bundle.hash).digest("hex").slice(0, 12)}` },
    },
    files: bundle.files.map((file) => new File([file.content as BlobPart], file.path, { type: contentTypeForModule(file.path, file.type) })),
  });
  const versionId = created.id;
  if (versionId == null) throw new Error("Cloudflare returned no version id");
  yield* verify(versionId);
  say({ ...summary, uploadedVersion: versionId, startupTimeMs: created.startupTimeMs, next: `deploy --version ${versionId} --base ${liveId}` });
});

Effect.runPromise(
  program.pipe(Effect.provide(Layer.mergeAll(CredentialsFromEnv, FetchHttpClient.layer, NodeServices.layer))) as Effect.Effect<void>,
).catch((error: unknown) => {
  // Never print a cause: request bodies and bindings must not reach a log.
  const { _tag, message } = (error ?? {}) as { _tag?: string; message?: string };
  console.error(`control-plane update failed: ${_tag ?? "Error"}: ${message ?? String(error).slice(0, 300)}`);
  process.exitCode = 1;
});
