/** Durable Object names. Injective, stable and URL-safe (`[A-Za-z0-9_-]`). */
import * as Schema from "effect/Schema";

export const SessionKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/)).pipe(Schema.brand("SessionKey"));
export type SessionKey = typeof SessionKey.Type;

export interface SessionRef {
  readonly source: string;
  readonly tenantId: string;
  /** The source app's own session/thread id. */
  readonly externalSessionId: string;
}

const encoder = new TextEncoder();
const isPlain = (byte: number) =>
  (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || byte === 0x2d;

/** `[A-Za-z0-9-]` verbatim, any other UTF-8 byte as `_` + two hex digits. */
const encodePart = (part: string): string =>
  Array.from(encoder.encode(part), (byte) =>
    isPlain(byte) ? String.fromCharCode(byte) : `_${byte.toString(16).padStart(2, "0")}`,
  ).join("");

/** `_-` cannot occur inside a part (`_` is always followed by hex there). */
const SEPARATOR = "_-";

export const sessionKey = (ref: SessionRef): SessionKey =>
  SessionKey.make([ref.source, ref.tenantId, ref.externalSessionId].map(encodePart).join(SEPARATOR));

/** The Durable Object name for a tenant (workspace). */
export const tenantKey = (source: string, tenantId: string): string =>
  [source, tenantId].map(encodePart).join(SEPARATOR);
