import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { link, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardBlobError, filesystemBlob } from "../src/Blob.ts";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });
const temporary = async () => {
  const directory = await mkdtemp(join(tmpdir(), "sortie-blob-"));
  directories.push(directory);
  return directory;
};
const encoded = (text: string) => new TextEncoder().encode(text);

describe("private Board attachments", () => {
  test("persist across instances, preserve type, and use opaque private file names", async () => {
    const directory = await temporary();
    await filesystemBlob(directory).put("board/attachments/id", encoded("hello"), "text/plain");
    expect(await filesystemBlob(directory).get("board/attachments/id")).toEqual({ data: encoded("hello"), contentType: "text/plain" });
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    const files = await readdir(directory);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}$/);
    expect((await stat(join(directory, files[0]!))).mode & 0o777).toBe(0o600);
    expect(await filesystemBlob(directory).get("missing")).toBeNull();
  });

  test("writes are immutable and retries with identical bytes are idempotent", async () => {
    const blob = filesystemBlob(await temporary());
    await Promise.all([blob.put("same", encoded("first"), "text/plain"), blob.put("same", encoded("first"), "text/plain")]);
    await expect(blob.put("same", encoded("second"), "text/plain")).rejects.toMatchObject({ code: "conflict" });
    expect((await blob.get("same"))?.data).toEqual(encoded("first"));
  });

  test("path-shaped keys cannot read or overwrite files outside the private store", async () => {
    const parent = await temporary();
    const target = join(parent, "outside");
    await writeFile(target, "sensitive");
    const blob = filesystemBlob(join(parent, "blob"));
    expect(await blob.get("../outside")).toBeNull();
    await blob.put("../outside", encoded("bounded"), "text/plain");
    expect(await readFile(target, "utf8")).toBe("sensitive");
  });

  test("symlinks and hardlinks cannot disclose unrelated files", async () => {
    const parent = await temporary();
    const directory = join(parent, "blob");
    const blob = filesystemBlob(directory);
    await blob.put("original", encoded("secret"), "text/plain");
    const name = (key: string) => join(directory, createHash("sha256").update(key).digest("hex"));
    await symlink(name("original"), name("symlink"));
    await expect(blob.get("symlink")).rejects.toBeInstanceOf(BoardBlobError);
    await link(name("original"), name("hardlink"));
    await expect(blob.get("hardlink")).rejects.toMatchObject({ code: "unsafe_path" });
    const rootLink = join(parent, "root-link");
    await symlink(directory, rootLink);
    await expect(filesystemBlob(rootLink).get("original")).rejects.toMatchObject({ code: "unsafe_path" });
  });

  test("bounds uploads and detects corrupted stored data without treating errors as missing", async () => {
    const directory = await temporary();
    const blob = filesystemBlob(directory, { maxBytes: 4 });
    await expect(blob.put("large", encoded("12345"), "text/plain")).rejects.toMatchObject({ code: "too_large" });
    await expect(blob.put("bad-type", encoded("123"), "text/plain\r\nInjected: yes")).rejects.toMatchObject({ code: "invalid_type" });
    await blob.put("valid", encoded("1234"), "text/plain");
    const files = await readdir(directory);
    await writeFile(join(directory, files[0]!), "corrupt");
    await expect(blob.get("valid")).rejects.toMatchObject({ code: "corrupt" });
  });
});
