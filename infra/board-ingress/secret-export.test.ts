import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));
const temporary = () => {
  const directory = mkdtempSync(join(tmpdir(), "sortie-token-export-"));
  directories.push(directory);
  return directory;
};
const script = join(import.meta.dir, "append-connector-token.mjs");

test("token export preserves existing bytes, restricts permissions, and never echoes the token", () => {
  const file = join(temporary(), "test.env");
  const existing = "EXISTING='unchanged'";
  const token = "new-test-token-".repeat(4);
  writeFileSync(file, existing, { mode: 0o644 });
  const result = spawnSync("node", [script, file], { input: token, encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(readFileSync(file, "utf8").startsWith(existing + "\n")).toBe(true);
  expect(readFileSync(file, "utf8")).toContain(`BOARD_CLOUDFLARE_TUNNEL_TOKEN='${token}'`);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(result.stdout + result.stderr).not.toContain(token);
  expect(result.stdout + result.stderr).not.toContain(existing);
});

test("invalid input and symlink destinations cannot alter an existing secret file", () => {
  const directory = temporary();
  const file = join(directory, "test.env");
  const link = join(directory, "linked.env");
  writeFileSync(file, "EXISTING=unchanged\n");
  symlinkSync(file, link);
  for (const [path, input] of [[file, "bad\nINJECTED=value"], [link, "new-test-token-".repeat(4)]]) {
    const result = spawnSync("node", [script, path!], { input, encoding: "utf8" });
    expect(result.status).not.toBe(0);
  }
  expect(readFileSync(file, "utf8")).toBe("EXISTING=unchanged\n");
});
