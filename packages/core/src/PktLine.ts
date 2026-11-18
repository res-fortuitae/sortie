/**
 * Minimal git smart-HTTP pkt-line parsing, used by the git proxy to inspect
 * the ref updates of a `git-receive-pack` request before forwarding it.
 *
 * A receive-pack request body starts with one pkt-line per ref update:
 *   `<old-sha> <new-sha> <refname>\0<capabilities>` (first line only has caps)
 * terminated by a flush packet (`0000`), followed by the packfile.
 */

export const ZERO_SHA = "0000000000000000000000000000000000000000";

export interface RefUpdate {
  readonly oldSha: string;
  readonly newSha: string;
  readonly ref: string;
}

export class PktLineError extends Error {
  readonly _tag = "PktLineError";
}

const decoder = new TextDecoder();

export const parseReceivePackCommands = (body: Uint8Array): ReadonlyArray<RefUpdate> => {
  const updates: RefUpdate[] = [];
  let offset = 0;
  while (offset + 4 <= body.length) {
    const lengthHex = decoder.decode(body.subarray(offset, offset + 4));
    const length = Number.parseInt(lengthHex, 16);
    if (Number.isNaN(length)) throw new PktLineError(`invalid pkt-line length "${lengthHex}"`);
    if (length === 0) return updates; // flush: commands end, packfile follows
    if (length < 4 || offset + length > body.length) {
      throw new PktLineError("truncated pkt-line");
    }
    const line = decoder
      .decode(body.subarray(offset + 4, offset + length))
      .split("\0")[0]!
      .replace(/\n$/, "");
    offset += length;
    if (line.startsWith("shallow ") || line.startsWith("push-cert")) continue;
    const [oldSha, newSha, ref] = line.split(" ");
    if (!oldSha || !newSha || !ref) throw new PktLineError(`malformed ref update "${line}"`);
    updates.push({ oldSha, newSha, ref });
  }
  throw new PktLineError("missing flush packet");
};

export interface PushPolicy {
  /** The only ref the session may update, e.g. `refs/heads/agent/eng-42`. */
  readonly allowedRef: string;
}

/** Returns a human-readable rejection reason, or `undefined` if allowed. */
export const checkPush = (updates: ReadonlyArray<RefUpdate>, policy: PushPolicy): string | undefined => {
  if (updates.length === 0) return "push contains no ref updates";
  for (const update of updates) {
    if (update.ref !== policy.allowedRef) {
      return `ref ${update.ref} is not writable by this session (allowed: ${policy.allowedRef})`;
    }
    if (update.newSha === ZERO_SHA) return `deleting ${update.ref} is not allowed`;
  }
  return undefined;
};

/** Encode one pkt-line (used to craft git error responses). */
export const pktLine = (text: string): string => {
  const length = new TextEncoder().encode(text).length + 4;
  return length.toString(16).padStart(4, "0") + text;
};
