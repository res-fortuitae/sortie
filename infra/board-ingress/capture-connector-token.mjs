#!/usr/bin/env node
/** Explicit post-apply step. Never imported by the stack or run during planning. */
import { spawnSync } from "node:child_process";
import { constants, closeSync, fsyncSync, openSync, unlinkSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";

let connectorFd;
let connectorPath;
let connectorComplete = false;
try {
  const accountId = process.env.BOARD_CLOUDFLARE_ACCOUNT_ID;
  const tunnelId = process.env.BOARD_CLOUDFLARE_TUNNEL_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!/^[a-f0-9]{32}$/i.test(accountId ?? "") || !/^[a-f0-9-]{36}$/i.test(tunnelId ?? "") || !apiToken) {
    throw new Error("missing input");
  }
  // Optional private output is create-only: never replace an existing credential file.
  connectorPath = process.env.BOARD_CONNECTOR_TOKEN_OUTPUT;
  if (connectorPath) {
    connectorFd = openSync(connectorPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  }
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}/token`, {
    headers: { authorization: `Bearer ${apiToken}` },
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("token retrieval failed");
  const body = await response.json();
  const token = body?.result;
  if (!body?.success || typeof token !== "string" || token.length < 32 || token.length > 32768 || !/^[A-Za-z0-9+/=_-]+$/.test(token)) {
    throw new Error("invalid response");
  }
  const appendScript = fileURLToPath(new URL("./append-connector-token.mjs", import.meta.url));
  const appendArgs = [appendScript];
  if (process.env.BOARD_SECRET_APPEND_PATH) appendArgs.push(process.env.BOARD_SECRET_APPEND_PATH);
  const appended = spawnSync(process.execPath, appendArgs, { input: token, stdio: ["pipe", "pipe", "pipe"] });
  if (appended.status !== 0) throw new Error("append failed");
  if (connectorFd !== undefined) {
    const bytes = Buffer.from(token);
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(connectorFd, bytes, offset, bytes.length - offset);
    fsyncSync(connectorFd);
    connectorComplete = true;
  }
  console.log("Connector token recorded in the append-only destination; optional private connector file prepared.");
} catch {
  console.error("Connector credential capture failed. No response body or credential was logged. A completed append may already exist; reconcile before retrying.");
  process.exitCode = 1;
} finally {
  if (connectorFd !== undefined) closeSync(connectorFd);
  if (connectorPath && connectorFd !== undefined && !connectorComplete) {
    try { unlinkSync(connectorPath); } catch { /* report only the sanitized primary failure */ }
  }
}
