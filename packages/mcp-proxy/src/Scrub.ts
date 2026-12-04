/** Removes a secret from a byte stream, wherever the chunks happen to split it. */
import * as Stream from "effect/Stream";

const REPLACEMENT = new TextEncoder().encode("[redacted]");

/** Shorter values would match ordinary text. */
const MIN_SECRET_BYTES = 8;

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const matchesAt = (bytes: Uint8Array, at: number, secret: Uint8Array): boolean => {
  for (let i = 0; i < secret.length && at + i < bytes.length; i++) if (bytes[at + i] !== secret[i]) return false;
  return true;
};

/** Output so far, and the tail that could still turn into the secret. */
const step = (pending: Uint8Array, chunk: Uint8Array, secret: Uint8Array): readonly [Uint8Array, Uint8Array] => {
  const bytes = pending.length === 0 ? chunk : concat([pending, chunk]);
  const out: Array<Uint8Array> = [];
  const first = secret[0] ?? 0;
  let start = 0;
  for (let at = bytes.indexOf(first); at !== -1; at = bytes.indexOf(first, at)) {
    if (!matchesAt(bytes, at, secret)) {
      at += 1;
      continue;
    }
    out.push(bytes.subarray(start, at));
    if (at + secret.length > bytes.length) return [bytes.slice(at), concat(out)];
    out.push(REPLACEMENT);
    at += secret.length;
    start = at;
  }
  return [new Uint8Array(0), concat([...out, bytes.subarray(start)])];
};

export const scrub =
  (secret: string | undefined) =>
  <E, R>(self: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E, R> => {
    const needle = new TextEncoder().encode(secret ?? "");
    if (needle.length < MIN_SECRET_BYTES) return self;
    const nonEmpty = (bytes: Uint8Array): ReadonlyArray<Uint8Array> => (bytes.length === 0 ? [] : [bytes]);
    return Stream.mapAccum(
      self,
      () => new Uint8Array(0),
      (pending: Uint8Array, chunk) => {
        const [tail, out] = step(pending, chunk, needle);
        return [tail, nonEmpty(out)] as const;
      },
      { onHalt: nonEmpty },
    );
  };
