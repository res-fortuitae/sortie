import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, shell } from "../src/Process.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("Process", () => {
  test("captures output and exit codes", async () => {
    const result = await Effect.runPromise(shell("echo out; echo err >&2; exit 3"));
    expect(result).toEqual({ exitCode: 3, stdout: "out\nerr\n", stderr: "" });
  });

  test("interruption kills the whole process group and waits for the child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sortie-proc-"));
    try {
      const pids = join(dir, "pids");
      // sh plus a backgrounded grandchild, both recording their pids.
      const fiber = Effect.runFork(
        run("sh", ["-c", `sleep 300 & echo "$$ $!" > ${pids}; wait`]),
      );
      let recorded = "";
      for (let i = 0; i < 100 && recorded.split(" ").length < 2; i++) {
        await Bun.sleep(20);
        try {
          recorded = readFileSync(pids, "utf8").trim();
        } catch {}
      }
      const [shPid, sleepPid] = recorded.split(" ").map(Number) as [number, number];
      expect(alive(shPid) && alive(sleepPid)).toBe(true);
      await Effect.runPromise(Fiber.interrupt(fiber));
      // The direct child is reaped by the time the interruption completes.
      expect(alive(shPid)).toBe(false);
      for (let i = 0; i < 50 && alive(sleepPid); i++) await Bun.sleep(20);
      expect(alive(sleepPid)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
