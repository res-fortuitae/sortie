/**
 * WebCrypto helpers shared by the Worker, the Durable Objects and the tests.
 * Everything here runs unchanged in workerd, Node and Bun.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const toHex = (bytes: ArrayBuffer | Uint8Array): string =>
  Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

export const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export const fromBase64Url = (text: string): Uint8Array => {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
};

/** Constant-time string comparison (length leaks, contents do not). */
export const timingSafeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

export const sha256Hex = (data: string): Effect.Effect<string> =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", encoder.encode(data))).pipe(Effect.map(toHex));

export const sha256HexBytes = (data: Uint8Array): Effect.Effect<string> =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", data as BufferSource)).pipe(Effect.map(toHex));

const hmacKey = (secret: string) =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);

export const hmacSha256Hex = (secret: string, data: string | Uint8Array): Effect.Effect<string> =>
  Effect.promise(async () => {
    const key = await hmacKey(secret);
    const body = typeof data === "string" ? encoder.encode(data) : data;
    return toHex(await crypto.subtle.sign("HMAC", key, body as BufferSource));
  });

export const verifyHmacSha256Hex = (
  secret: string,
  data: string | Uint8Array,
  signatureHex: string,
): Effect.Effect<boolean> =>
  hmacSha256Hex(secret, data).pipe(
    Effect.map((expected) => timingSafeEqual(expected, signatureHex.trim().toLowerCase())),
  );

/** A key for one purpose, independent of every other purpose's. */
export const deriveKey = (secret: string, purpose: string): Effect.Effect<string> =>
  hmacSha256Hex(secret, `sortie:key:${purpose}`);

// ---------------------------------------------------------------------------
// Envelope encryption for credentials at rest (AES-256-GCM, key from secret).
// ---------------------------------------------------------------------------

const aesKey = async (secret: string) => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`aes:${secret}`));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
};

/** Encrypt `plaintext`; the result is `base64url(iv).base64url(ciphertext)`. */
export const seal = (secret: string, plaintext: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await aesKey(secret);
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plaintext));
    return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
  });

export class SealError extends Schema.TaggedError<SealError>()("SealError", { message: Schema.String }) {}

export const open = (secret: string, sealed: string): Effect.Effect<string, SealError> =>
  Effect.tryPromise({
    try: async () => {
      const [iv, ct] = sealed.split(".");
      if (!iv || !ct) throw new Error("malformed sealed value");
      const key = await aesKey(secret);
      const pt = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64Url(iv) as BufferSource },
        key,
        fromBase64Url(ct) as BufferSource,
      );
      return decoder.decode(pt);
    },
    catch: (cause) => new SealError({ message: `cannot decrypt: ${String(cause)}` }),
  });

// ---------------------------------------------------------------------------
// Signed, expiring links (settings pages, OAuth `state`).
// ---------------------------------------------------------------------------

export const LinkClaims = Schema.StructWithRest(Schema.Struct({ exp: Schema.Finite }), [
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite])),
]);
export type LinkClaims = typeof LinkClaims.Type;

const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(LinkClaims));

export const signClaims = (secret: string, claims: LinkClaims): Effect.Effect<string> => {
  const payload = toBase64Url(encoder.encode(JSON.stringify(claims)));
  return hmacSha256Hex(secret, payload).pipe(Effect.map((sig) => `${payload}.${sig}`));
};

export const verifyClaims = (
  secret: string,
  token: string,
  now: number,
): Effect.Effect<LinkClaims | undefined> =>
  Effect.gen(function* () {
    const [payload, sig] = token.split(".");
    if (!payload || !sig) return undefined;
    if (!(yield* verifyHmacSha256Hex(secret, payload, sig))) return undefined;
    const claims = decodeClaims(decoder.decode(fromBase64Url(payload)));
    return Option.getOrUndefined(Option.filter(claims, ({ exp }) => exp > now));
  });
