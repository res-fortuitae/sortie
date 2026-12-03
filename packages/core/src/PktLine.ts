/**
 * Minimal git smart-HTTP pkt-line parsing, used by the git proxy to inspect
 * the ref updates of a `git-receive-pack` request before forwarding it, and
 * to answer a refused push the way `git receive-pack` itself would.
 *
 * A receive-pack request body starts with one pkt-line per ref update:
 *   `<old-sha> <new-sha> <refname>\0<capabilities>` (first line only has caps)
 * terminated by a flush packet (`0000`), followed by the packfile.
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const ZERO_SHA = "0000000000000000000000000000000000000000";

/** The flush packet. */
export const FLUSH = "0000";

/** Largest pkt-line git accepts (`LARGE_PACKET_MAX`), header included. */
export const LARGE_PACKET_MAX = 65520;

export interface RefUpdate {
  readonly oldSha: string;
  readonly newSha: string;
  readonly ref: string;
}

/** The parsed command section of a receive-pack request. */
export interface ReceivePackRequest {
  readonly updates: ReadonlyArray<RefUpdate>;
  /** Capabilities the client requested (after `\0` on the first command). */
  readonly capabilities: ReadonlyArray<string>;
}

export class PktLineError extends Schema.TaggedError<PktLineError>()("PktLineError", { message: Schema.String }) {}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export const parseReceivePackRequest = (body: Uint8Array): Result.Result<ReceivePackRequest, PktLineError> => {
  const invalid = (message: string) => Result.fail(new PktLineError({ message }));
  const updates: RefUpdate[] = [];
  let capabilities: ReadonlyArray<string> | undefined;
  let offset = 0;
  while (offset + 4 <= body.length) {
    const lengthHex = decoder.decode(body.subarray(offset, offset + 4));
    const length = /^[0-9a-fA-F]{4}$/.test(lengthHex) ? Number.parseInt(lengthHex, 16) : Number.NaN;
    if (Number.isNaN(length)) return invalid(`invalid pkt-line length "${lengthHex}"`);
    if (length === 0) return Result.succeed({ updates, capabilities: capabilities ?? [] }); // flush: packfile follows
    if (length < 4 || offset + length > body.length) {
      return invalid("truncated pkt-line");
    }
    const raw = decoder.decode(body.subarray(offset + 4, offset + length)).replace(/\n$/, "");
    offset += length;
    const nul = raw.indexOf("\0");
    const line = nul === -1 ? raw : raw.slice(0, nul);
    if (nul !== -1 && capabilities === undefined) {
      capabilities = raw
        .slice(nul + 1)
        .split(" ")
        .filter((capability) => capability.length > 0);
    }
    if (line.startsWith("shallow ") || line.startsWith("push-cert")) continue;
    const [oldSha, newSha, ref] = line.split(" ");
    if (!oldSha || !newSha || !ref) return invalid(`malformed ref update "${line}"`);
    updates.push({ oldSha, newSha, ref });
  }
  return invalid("missing flush packet");
};

export interface PushPolicy {
  /** The only ref the session may update, e.g. `refs/heads/agent/eng-42`. */
  readonly allowedRef: string;
}

/** Why one ref update breaks the policy, or `undefined` if it is allowed. */
export const refRejection = (update: RefUpdate, policy: PushPolicy): string | undefined => {
  if (update.ref !== policy.allowedRef) {
    return `ref ${update.ref} is not writable by this session (allowed: ${policy.allowedRef})`;
  }
  if (update.newSha === ZERO_SHA) return `deleting ${update.ref} is not allowed`;
  return undefined;
};

/** Returns a human-readable rejection reason, or `undefined` if allowed. */
export const checkPush = (updates: ReadonlyArray<RefUpdate>, policy: PushPolicy): string | undefined => {
  if (updates.length === 0) return "push contains no ref updates";
  for (const update of updates) {
    const reason = refRejection(update, policy);
    if (reason !== undefined) return reason;
  }
  return undefined;
};

/** Encode one pkt-line (used to craft git error responses). */
export const pktLine = (text: string): string => {
  const length = encoder.encode(text).length + 4;
  return length.toString(16).padStart(4, "0") + text;
};

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

/** Encode one pkt-line around at most {@link LARGE_PACKET_MAX} - 4 raw bytes. */
export const pktLineBytes = (data: Uint8Array): Uint8Array => {
  const length = data.length + 4;
  return concat([encoder.encode(length.toString(16).padStart(4, "0")), data]);
};

/** Side-band flavours a receive-pack client can request. */
export type Sideband = "side-band-64k" | "side-band";

/** The side-band the client asked for (`side-band-64k` wins), if any. */
export const requestedSideband = (capabilities: ReadonlyArray<string>): Sideband | undefined =>
  capabilities.includes("side-band-64k")
    ? "side-band-64k"
    : capabilities.includes("side-band")
      ? "side-band"
      : undefined;

/**
 * Multiplex `data` onto side-band `channel` (1 = pack/report data,
 * 2 = progress shown as `remote: …`, 3 = fatal error), chunked like git's
 * `send_sideband`: each packet is `<len><channel byte><payload>`.
 */
export const sidebandPackets = (channel: 1 | 2 | 3, data: Uint8Array, sideband: Sideband): Uint8Array => {
  const maxPayload = (sideband === "side-band-64k" ? LARGE_PACKET_MAX : 1000) - 5;
  const packets: Uint8Array[] = [];
  for (let offset = 0; offset < data.length; offset += maxPayload) {
    const chunk = data.subarray(offset, offset + maxPayload);
    packets.push(pktLineBytes(concat([new Uint8Array([channel]), chunk])));
  }
  return concat(packets);
};

/** One `ng`/`ok` line per ref of a report-status. */
export interface RefStatus {
  readonly ref: string;
  /** `undefined` = accepted (`ok <ref>`), else `ng <ref> <reason>`. */
  readonly rejection?: string;
}

/** Status reasons are a single line: git reads up to the newline. */
const oneLine = (text: string): string => text.replace(/[\r\n\0]+/g, " ").trim();

/**
 * The `report-status` section a receive-pack server sends after the pack:
 * `unpack ok`, one `ok <ref>` / `ng <ref> <reason>` per ref, then a flush.
 */
export const reportStatus = (refs: ReadonlyArray<RefStatus>, unpack: string = "ok"): Uint8Array =>
  encoder.encode(
    [
      pktLine(`unpack ${oneLine(unpack)}\n`),
      ...refs.map((status) =>
        pktLine(status.rejection === undefined ? `ok ${status.ref}\n` : `ng ${status.ref} ${oneLine(status.rejection)}\n`),
      ),
      FLUSH,
    ].join(""),
  );

export interface ReceivePackResultOptions {
  readonly capabilities: ReadonlyArray<string>;
  readonly refs: ReadonlyArray<RefStatus>;
  /** Shown as `remote: …` lines when the client uses a side-band. */
  readonly message?: string;
}

/**
 * The full `application/x-git-receive-pack-result` body for a push the
 * client asked `report-status` (or `report-status-v2`) for, mirroring git's
 * `receive-pack`: with a side-band, the message goes on channel 2 and the
 * report-status (including its own flush) on channel 1, then a final flush.
 * Returns `undefined` when the client did not request a status report — it
 * would not read one, so there is no in-protocol way to tell it why.
 */
export const receivePackResult = (options: ReceivePackResultOptions): Uint8Array | undefined => {
  const reports =
    options.capabilities.includes("report-status") || options.capabilities.includes("report-status-v2");
  // Without a status report git never reads a reason: a side-band 3 error or
  // an `ERR` pkt-line makes it print the refs as pushed (verified with git
  // 2.54), so the caller must fail at the HTTP level instead.
  if (!reports) return undefined;
  const report = reportStatus(options.refs);
  const sideband = requestedSideband(options.capabilities);
  if (sideband === undefined) return report;
  const message = options.message
    ? sidebandPackets(2, encoder.encode(options.message.endsWith("\n") ? options.message : `${options.message}\n`), sideband)
    : new Uint8Array(0);
  return concat([message, sidebandPackets(1, report, sideband), encoder.encode(FLUSH)]);
};
