/**
 * Runs `check.ts` as a standalone program, for a VM started from a runner snapshot (`--no-env`, so it holds no
 * credentials). Bundle it next to the snapshot's SDK, so the pinned CLI is the one checked:
 *
 *   bun --no-env-file build packages/runner/test/real-cli/main.ts --target=node --format=esm \
 *     --external '@anthropic-ai/claude-agent-sdk' --outfile /tmp/real-cli.mjs
 *   boat new --from <runner snapshot> --no-env --type default
 *   (copy /tmp/real-cli.mjs to /home/user/.sortie/app/real-cli.mjs on the VM)
 *   node /home/user/.sortie/app/real-cli.mjs [--oxlint] [--browser] [--dont-ask]
 *
 * Prints one line per check and exits non-zero when any fails. Outputs never contain the planted secrets.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRealCliCheck } from "./check.ts";

const INHERITED = ["PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"];
const env = Object.fromEntries(
  INHERITED.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])),
);
const root = mkdtempSync(join(tmpdir(), "sortie-real-cli-"));
const permissionMode = process.argv.includes("--dont-ask") ? "dontAsk" : "acceptEdits";
console.log(`permission mode: ${permissionMode}`);
const results = await runRealCliCheck({
  root,
  env,
  oxlint: process.argv.includes("--oxlint"),
  browser: process.argv.includes("--browser"),
  permissionMode,
});
for (const result of results) {
  console.log(`${result.passed ? "PASS" : "FAIL"} ${result.name}`);
  if (!result.passed || process.argv.includes("--verbose")) console.log(result.output.replace(/^/gm, "    "));
}
console.log(`root: ${root}`);
process.exit(results.every((result) => result.passed) ? 0 : 1);
