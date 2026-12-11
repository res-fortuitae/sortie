import type { BlobStore } from "@vercel/board/backend-postgres";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, opendir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

const MAGIC = Buffer.from("SORTIEBLOB1\n");
const MAX_TYPE_BYTES = 1024;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

export class BoardBlobError extends Error {
  readonly code: "invalid_key" | "invalid_type" | "too_large" | "unsafe_path" | "conflict" | "corrupt" | "io";
  constructor(code: BoardBlobError["code"]) {
    super(`Board attachment storage: ${code}`);
    this.name = "BoardBlobError";
    this.code = code;
  }
}

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;

/** Private immutable files; no public URLs or direct-upload capability. Back up the entire directory. */
export const filesystemBlob = (directory: string, options: { readonly maxBytes?: number } = {}): BlobStore => {
  const root = resolve(directory);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new BoardBlobError("too_large");
  let ready: Promise<void> | undefined;
  const initialize = () => ready ??= (async () => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid !== undefined && stat.uid !== process.getuid())) {
      throw new BoardBlobError("unsafe_path");
    }
    await chmod(root, 0o700);
  })();
  const filename = (key: string): string => {
    // Keys are identities, never filesystem paths. Board itself uses slash-separated keys.
    if (key.length === 0 || Buffer.byteLength(key) > 4096 || key.includes("\0")) throw new BoardBlobError("invalid_key");
    return join(root, createHash("sha256").update(key).digest("hex"));
  };
  const isPublishing = async (stat: { nlink: number; ino: number; dev: number }): Promise<boolean> => {
    if (stat.nlink !== 2) return false;
    // Atomic publication briefly leaves the private staging name linked too; a crash can leave it.
    for await (const entry of await opendir(root)) {
      if (!entry.name.startsWith(".pending-")) continue;
      const pending = await lstat(join(root, entry.name)).catch(() => null);
      if (pending?.isFile() && pending.ino === stat.ino && pending.dev === stat.dev) return true;
    }
    return false;
  };
  const get: BlobStore["get"] = async (key) => {
    const path = filename(key);
    try {
      await initialize();
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || (stat.nlink !== 1 && !await isPublishing(stat))) throw new BoardBlobError("unsafe_path");
        if (stat.size > MAGIC.length + 2 + MAX_TYPE_BYTES + maxBytes) throw new BoardBlobError("too_large");
        // A changed file must not turn the bounded check above into an unbounded readFile().
        const bytes = Buffer.alloc(stat.size);
        let read = 0;
        while (read < bytes.length) {
          const result = await file.read(bytes, read, bytes.length - read, null);
          if (result.bytesRead === 0) throw new BoardBlobError("corrupt");
          read += result.bytesRead;
        }
        if ((await file.read(Buffer.alloc(1), 0, 1, null)).bytesRead !== 0) throw new BoardBlobError("corrupt");
        if (bytes.length < MAGIC.length + 2 || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new BoardBlobError("corrupt");
        const typeLength = bytes.readUInt16BE(MAGIC.length);
        const offset = MAGIC.length + 2 + typeLength;
        if (typeLength < 1 || typeLength > MAX_TYPE_BYTES || offset > bytes.length || bytes.length - offset > maxBytes) {
          throw new BoardBlobError("corrupt");
        }
        const contentType = bytes.subarray(MAGIC.length + 2, offset).toString("utf8");
        if (!/^[\x20-\x7e]+$/.test(contentType)) throw new BoardBlobError("corrupt");
        return { data: new Uint8Array(bytes.subarray(offset)), contentType };
      } finally {
        await file.close();
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      if (error instanceof BoardBlobError) throw error;
      throw new BoardBlobError(errorCode(error) === "ELOOP" ? "unsafe_path" : "io");
    }
  };
  return {
    get,
    async put(key, data, contentType) {
      const path = filename(key);
      if (data.byteLength > maxBytes) throw new BoardBlobError("too_large");
      if (contentType.length === 0 || Buffer.byteLength(contentType) > MAX_TYPE_BYTES || !/^[\x20-\x7e]+$/.test(contentType)) {
        throw new BoardBlobError("invalid_type");
      }
      const type = Buffer.from(contentType);
      const header = Buffer.alloc(MAGIC.length + 2);
      MAGIC.copy(header);
      header.writeUInt16BE(type.length, MAGIC.length);
      const temporary = join(root, `.pending-${randomUUID()}`);
      try {
        await initialize();
        const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
          await file.writeFile(Buffer.concat([header, type, data]));
          await file.sync();
        } finally {
          await file.close();
        }
        try {
          // An atomic link refuses to overwrite an existing object; rename() would replace it.
          await link(temporary, path);
        } catch (error) {
          if (errorCode(error) !== "EEXIST") throw error;
          const existing = await get(key);
          if (existing === null || existing.data instanceof ReadableStream || existing.contentType !== contentType || !Buffer.from(existing.data).equals(Buffer.from(data))) {
            throw new BoardBlobError("conflict");
          }
        }
        await unlink(temporary);
        const parent = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await parent.sync(); } finally { await parent.close(); }
      } catch (error) {
        if (error instanceof BoardBlobError) throw error;
        throw new BoardBlobError(errorCode(error) === "ELOOP" ? "unsafe_path" : "io");
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
    },
  };
};
