import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Processes, shell } from "../src/Processes.ts";
import { layerProcessesNode } from "./support.ts";

const provide = Effect.provide(layerProcessesNode);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("Processes", () => {
  test("captures output and exit codes", async () => {
    expect(await Effect.runPromise(shell("echo out; echo err >&2; exit 3", { cwd: "/" }).pipe(provide))).toMatchObject({
      exitCode: 3,
      stdout: expect.stringContaining("err"),
    });
  });

  test("an environment can be the whole of it", async () => {
    const result = await Effect.runPromise(
      Processes.pipe(
        Effect.flatMap((p) => p.run("/usr/bin/env", [], { cwd: "/", env: { A: "1" }, extendEnv: false })),
        provide,
      ),
    );
    expect(result.stdout).toContain("A=1");
    expect(result.stdout).not.toContain("HOME=");
  });

  test("a missing command is an error", async () => {
    const error = await Effect.runPromise(
      Effect.flip(Processes.pipe(Effect.flatMap((p) => p.run("no-such-command-x", [], { cwd: "/" })))).pipe(provide),
    );
    expect(error._tag).toBe("ProcessError");
  });

  test("interruption ends the whole process group", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sortie-proc-"));
    const pids = join(dir, "pids");
    const fiber = Effect.runFork(
      shell(`sleep 300 & echo "$$ $!" > ${pids}.tmp; mv ${pids}.tmp ${pids}; wait`, { cwd: "/" }).pipe(provide),
    );
    while (!existsSync(pids)) await Bun.sleep(10);
    const recorded = readFileSync(pids, "utf8").trim().split(" ").map(Number);
    expect(recorded.every(alive)).toBe(true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(recorded.some(alive)).toBe(false);
    rmSync(dir, { recursive: true });
  });
});
