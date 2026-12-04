import * as Boat from "@alchemy.run/boat";
import { RUNNER_ENTRY } from "@sortie/runner/Sandbox";
import { afterAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environments } from "../index.ts";
import { bundleRunner, CHUNK_CHARS, runnerInstallCommands } from "../runner-bundle.ts";

// Compile-time check: an environment's snapshot is what `Boat.CreateSandbox` takes.
export const bindAll = Effect.gen(function* () {
  for (const env of environments) yield* Boat.CreateSandbox(yield* env.snapshot);
});

const dir = mkdtempSync(join(tmpdir(), "sortie-runner-bundle-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const sh = (command: string) => spawnSync("bash", ["-c", command], { encoding: "utf8" });

describe("runner install commands", () => {
  test("write the bundle in chunks and verify its sha256", () => {
    const bundle = new TextEncoder().encode("x".repeat(10) + crypto.randomUUID().repeat(4000));
    const target = join(dir, "chunked", "runner.mjs");
    const commands = runnerInstallCommands(bundle, target);
    expect(commands.length).toBeGreaterThan(2);
    for (const command of commands.slice(1, -1)) expect(command.length).toBeLessThan(CHUNK_CHARS + 200);
    for (const command of commands) expect(sh(command).status).toBe(0);
    expect(new Uint8Array(readFileSync(target))).toEqual(bundle);
  });

  test("a corrupted chunk fails the snapshot", () => {
    const target = join(dir, "corrupt", "runner.mjs");
    const commands = [...runnerInstallCommands(new TextEncoder().encode("console.log(1)\n".repeat(100)), target)];
    commands[1] = commands[1]!.replace(/'([A-Za-z0-9+/])/, "'A");
    const results = commands.map((command) => sh(command).status);
    expect(results.at(-1)).not.toBe(0);
  });

  test("default target is the runner entry next to the SDK", () => {
    expect(runnerInstallCommands(new Uint8Array([1])).at(-1)).toContain(RUNNER_ENTRY);
  });
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer();
    server.listen(0, () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

describe("bundled runner", () => {
  test("is one small ESM file that serves /health, /status and rejects a bad /start", async () => {
    const bundle = await Effect.runPromise(bundleRunner);
    expect(bundle.byteLength).toBeLessThan(1024 * 1024);
    const text = new TextDecoder().decode(bundle);
    // The SDK stays external (loaded from the snapshot's node_modules).
    expect(text).toContain("@anthropic-ai/claude-agent-sdk");

    const entry = join(dir, "runner.mjs");
    for (const command of runnerInstallCommands(bundle, entry)) expect(sh(command).status).toBe(0);

    const port = await freePort();
    const child = spawn("node", [entry], { env: { ...process.env, PORT: String(port) }, stdio: "pipe" });
    try {
      const base = `http://127.0.0.1:${port}`;
      let health: Response | undefined;
      for (let i = 0; i < 100 && !health; i++) {
        health = await fetch(`${base}/health`).catch(() => undefined);
        if (!health) await Bun.sleep(100);
      }
      expect(health?.status).toBe(200);
      expect(await health?.text()).toBe("ok");
      expect(await (await fetch(`${base}/status`)).json()).toEqual({ state: "idle" });
      const bad = await fetch(`${base}/start`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      expect(bad.status).toBe(400);
    } finally {
      child.kill("SIGTERM");
    }
  }, 60_000);
});
