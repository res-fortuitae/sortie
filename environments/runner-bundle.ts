/**
 * Plan-time only: bundles the runner (`@sortie/runner/main`) and turns it
 * into the setup commands of every environment's runner snapshot (see
 * `./snapshot.ts`). Provide `RunnerBundleLive` on the alchemy stack; never
 * import this module from the control plane (it pulls in the bundler).
 *
 * The bundle (~160 KB minified, ~55 KB gzipped) travels inside the snapshot's
 * setup commands as gzip+base64 chunks, so the snapshot's setup hash — and
 * with it the rebuild of the runner layer — follows the runner's code.
 */
import { RUNNER_ENTRY } from "@sortie/runner/Sandbox";
import * as Bundle from "alchemy/Bundle";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { RunnerBundle } from "./snapshot.ts";

/**
 * Never bundled: the SDK spawns a native binary resolved relative to its own
 * module, so it is loaded from the snapshot's `node_modules`.
 */
export const RUNNER_EXTERNALS: ReadonlyArray<string> = ["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/claude-agent-sdk/*"];

/** Characters of base64 per setup command. */
export const CHUNK_CHARS = 32 * 1024;

/** POSIX single quotes. base64 never contains `'`, but stay safe. */
const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/**
 * Setup commands that write `bundle` to `target` and verify its sha256:
 * append gzip+base64 chunks, decode, check.
 */
export const runnerInstallCommands = (bundle: Uint8Array, target: string = RUNNER_ENTRY): ReadonlyArray<string> => {
  const encoded = Buffer.from(gzipSync(bundle, { level: 9 })).toString("base64");
  const sha256 = createHash("sha256").update(bundle).digest("hex");
  const staging = `${target}.gz.b64`;
  const chunks: string[] = [];
  for (let i = 0; i < encoded.length; i += CHUNK_CHARS) chunks.push(encoded.slice(i, i + CHUNK_CHARS));
  return [
    `mkdir -p ${quote(dirname(target))} && : > ${quote(staging)}`,
    ...chunks.map((chunk) => `printf %s ${quote(chunk)} >> ${quote(staging)}`),
    `base64 -d < ${quote(staging)} | gunzip > ${quote(target)} && rm -f ${quote(staging)} && echo ${quote(`${sha256}  ${target}`)} | sha256sum -c -`,
  ];
};

const runnerMain = resolve(dirname(fileURLToPath(import.meta.resolve("@sortie/runner/Sandbox"))), "main.ts");

/** Bundle the runner's process entry for Node (ESM, one file, minified). */
export const bundleRunner = Effect.gen(function* () {
  const output = yield* Bundle.build(
    {
      input: runnerMain,
      cwd: dirname(dirname(runnerMain)),
      platform: "node",
      external: [...RUNNER_EXTERNALS],
      resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
    },
    { format: "esm", minify: true, sourcemap: false, codeSplitting: false, entryFileNames: "runner.mjs" },
  );
  const entry = output.files[0];
  return typeof entry.content === "string" ? new TextEncoder().encode(entry.content) : entry.content;
});

export const RunnerBundleLive = Layer.effect(
  RunnerBundle,
  bundleRunner.pipe(
    Effect.map((bundle) => ({ commands: runnerInstallCommands(bundle) })),
    Effect.orDie,
  ),
);
