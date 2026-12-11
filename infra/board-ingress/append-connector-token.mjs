#!/usr/bin/env node
/** Read a newly obtained token from a private pipe, never read the destination. */
import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, openSync, readSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const destination = args[0] ?? fileURLToPath(new URL("../../.env.prod", import.meta.url));
if (args.length > 1 || process.stdin.isTTY) {
  console.error("Pass the newly obtained connector token through a private stdin pipe; optional argument is the destination path.");
  process.exit(1);
}

let fd;
try {
  const input = Buffer.alloc(32769);
  let size = 0;
  while (size < input.length) {
    const count = readSync(0, input, size, input.length - size, null);
    if (count === 0) break;
    size += count;
  }
  const token = input.subarray(0, size).toString("utf8").trim();
  if (size === input.length || token.length < 32 || !/^[A-Za-z0-9+/=_-]+$/.test(token)) {
    throw new Error("invalid token");
  }
  fd = openSync(destination, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("unsafe destination");
  fchmodSync(fd, 0o600);
  const bytes = Buffer.from(`\n# Board tunnel connector token\nBOARD_CLOUDFLARE_TUNNEL_TOKEN='${token}'\n`);
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
  fsyncSync(fd);
  console.log("Saved BOARD_CLOUDFLARE_TUNNEL_TOKEN without reading existing file contents.");
} catch {
  // Error objects or upstream input may contain credentials; never echo either.
  console.error("Connector token was not saved successfully. Check private input and destination permissions.");
  process.exitCode = 1;
} finally {
  if (fd !== undefined) closeSync(fd);
}
