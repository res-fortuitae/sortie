/**
 * The runner's Claude options against the real, pinned CLI and its bubblewrap sandbox (see `real-cli/check.ts`).
 * Linux only, with bubblewrap and socat installed and the npm registry reachable; opt in with `SORTIE_REAL_CLI=1`
 * (`SORTIE_REAL_CLI_OXLINT=1` adds oxlint's JS-plugin run, which needs ~6 GiB of RAM + swap). Elsewhere, run the
 * bundled check on a VM started from a runner snapshot (`real-cli/main.ts`).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRealCliCheck } from "./real-cli/check.ts";

const enabled = process.env["SORTIE_REAL_CLI"] === "1" && process.platform === "linux" && existsSync("/usr/bin/bwrap");
const INHERITED = ["PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"];

describe.skipIf(!enabled)("real CLI sandbox", () => {
  test.each(["acceptEdits", "dontAsk"] as const)(
    "%s: agents install, add dependencies and run tools and scripts; credentials and trusted files stay out of reach",
    async (permissionMode) => {
      const root = mkdtempSync(join(tmpdir(), "sortie-real-cli-"));
      try {
        const env = Object.fromEntries(INHERITED.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));
        const results = await runRealCliCheck({ root, env, oxlint: process.env["SORTIE_REAL_CLI_OXLINT"] === "1", permissionMode });
        expect(results.filter((result) => !result.passed)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    15 * 60 * 1000,
  );
});
