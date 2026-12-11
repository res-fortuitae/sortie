/** Secrets derived from BOARD_LISTENER_SECRET: Board claim tokens and dispatch-scoped MCP bearers. */
import * as Redacted from "effect/Redacted";
import { createHmac, timingSafeEqual } from "node:crypto";

const mac = (secret: Redacted.Redacted<string>, text: string) =>
  createHmac("sha256", Redacted.value(secret)).update(text).digest("base64url");

/** 32 bytes in base64url, as Board asks, and the same after a restart, so a restarted bridge keeps its claims. */
export const claimToken = (secret: Redacted.Redacted<string>, taskId: string) => mac(secret, `board-claim:${taskId}`);

/** From the dispatch's creation, so retries mint the same bearer. Staleness is enforced per call, not by expiry. */
export const MCP_TTL_MS = 30 * 60 * 60_000;

/**
 * A bearer naming exactly one dispatch (which names its feature, stage, agent and generation). It proves only
 * that this bridge minted it; every MCP call also checks the dispatch is still the feature's current work.
 */
export const mintBearer = (secret: Redacted.Redacted<string>, dispatchId: string, issuedAt: number): string => {
  const claims = `${Buffer.from(dispatchId).toString("base64url")}.${issuedAt + MCP_TTL_MS}`;
  return `${claims}.${mac(secret, `mcp:${claims}`)}`;
};

export const verifyBearer = (secret: Redacted.Redacted<string>, header: string | null, now: number): string | null => {
  const match = /^Bearer ([A-Za-z0-9_-]{1,2048})\.(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(header ?? "");
  if (match === null) return null;
  const [, id = "", expires = "", given = ""] = match;
  const expected = mac(secret, `mcp:${id}.${expires}`);
  if (!timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return null;
  if (Number(expires) <= now) return null;
  const dispatchId = Buffer.from(id, "base64url").toString("utf8");
  return dispatchId.length > 0 && Buffer.from(dispatchId).toString("base64url") === id ? dispatchId : null;
};
