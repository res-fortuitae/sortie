#!/usr/bin/env node
// Accept newly provisioned values over stdin. Never read the destination.
import { constants, openSync, fstatSync, fchmodSync, writeSync, fsyncSync, closeSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

let fd;
try {
  const values = JSON.parse(readFileSync(0, "utf8"));
  const entries = Object.entries(values);
  if (!entries.length || entries.some(([key, value]) => !/^(BOARD_[A-Z0-9_]+|HTTP_API_KEYS|HTTP_CALLBACK_HOSTS|OWNER_HTTP_USER_IDS|OWNER_GITHUB_INSTALLATION_IDS)$/.test(key) || typeof value !== "string" || /[\r\n\0']/.test(value))) throw new Error();
  const path = process.argv[2] ?? fileURLToPath(new URL("../../.env.prod", import.meta.url));
  fd = openSync(path, constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error();
  fchmodSync(fd, 0o600);
  const data = Buffer.from("\n# Board provisioned settings\n" + entries.map(([key, value]) => `${key}='${value}'\n`).join(""));
  let offset = 0;
  while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
  fsyncSync(fd);
  console.log(`Saved ${entries.length} Board settings without reading the destination.`);
} catch {
  console.error("Could not append Board settings; input and destination were not displayed.");
  process.exitCode = 1;
} finally {
  if (fd !== undefined) closeSync(fd);
}
