/**
 * Request signing, the same in both directions:
 * `x-sortie-signature: sha256=<hex HMAC-SHA256 of "<ts>\n<METHOD>\n<path+query>\n<idempotency-key>\n<body>">`,
 * with `x-sortie-timestamp: <epoch ms>` and `x-sortie-key-id`. The idempotency
 * key is empty for a request without the header. No part before the body can
 * hold a newline, so each text is signed in its own place.
 */
import { Crypto } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const TIMESTAMP_HEADER = "x-sortie-timestamp";
export const SIGNATURE_HEADER = "x-sortie-signature";
export const KEY_ID_HEADER = "x-sortie-key-id";
export const IDEMPOTENCY_HEADER = "idempotency-key";
export const DELIVERY_HEADER = "x-sortie-delivery";
export const EVENT_SEQ_HEADER = "x-sortie-event-seq";

export const MAX_SKEW_MS = 5 * 60_000;

export interface HttpKey {
  /** `x-sortie-key-id`. */
  readonly id: string;
  readonly secret: Redacted.Redacted<string>;
}

export interface SignedParts {
  readonly method: string;
  /** Path and query as sent, e.g. `/v1/sessions/ses_1/events?after=3`. */
  readonly target: string;
  readonly body: string;
}

export const SignatureFailure = Schema.Literals(["missing", "unknown_key", "stale", "mismatch", "replayed"]);
export type SignatureFailure = typeof SignatureFailure.Type;

export class InvalidSignature extends Schema.TaggedError<InvalidSignature>()("InvalidSignature", {
  reason: SignatureFailure,
}) {}

/** Path and query of `url`, as a server sees them. */
export const targetOf = (url: URL): string => `${url.pathname}${url.search}`;

const PREFIX = "sha256=";

const signingString = (timestamp: string, { method, target, body }: SignedParts, idempotencyKey: string): string =>
  [timestamp, method.toUpperCase(), target, idempotencyKey, body].join("\n");

/** The headers that authenticate `parts` (and the `idempotency-key` sent with them), stamped with the current clock. */
export const sign = (key: HttpKey, parts: SignedParts & { readonly idempotencyKey?: string }): Effect.Effect<Record<string, string>> =>
  Effect.gen(function* () {
    const timestamp = String(yield* Clock.currentTimeMillis);
    const hex = yield* Crypto.hmacSha256Hex(Redacted.value(key.secret), signingString(timestamp, parts, parts.idempotencyKey ?? ""));
    return { [TIMESTAMP_HEADER]: timestamp, [KEY_ID_HEADER]: key.id, [SIGNATURE_HEADER]: `${PREFIX}${hex}` };
  });

export interface Verified {
  readonly keyId: string;
  /** Lowercase hex, unique to this signed request. */
  readonly signature: string;
}

/** Header names in `headers` are lowercase. */
export const verify = (
  keys: ReadonlyArray<HttpKey>,
  parts: SignedParts,
  headers: Readonly<Record<string, string | undefined>>,
): Effect.Effect<Verified, InvalidSignature> =>
  Effect.gen(function* () {
    const timestamp = headers[TIMESTAMP_HEADER];
    const keyId = headers[KEY_ID_HEADER];
    const header = headers[SIGNATURE_HEADER];
    if (timestamp === undefined || keyId === undefined || header === undefined) {
      return yield* new InvalidSignature({ reason: "missing" });
    }
    if (!/^\d{1,15}$/.test(timestamp) || !header.startsWith(PREFIX)) {
      return yield* new InvalidSignature({ reason: "missing" });
    }
    const candidates = keys.filter((key) => key.id === keyId);
    if (candidates.length === 0) return yield* new InvalidSignature({ reason: "unknown_key" });
    const now = yield* Clock.currentTimeMillis;
    if (Math.abs(now - Number(timestamp)) > MAX_SKEW_MS) return yield* new InvalidSignature({ reason: "stale" });
    const signature = header.slice(PREFIX.length).toLowerCase();
    const matches = yield* Effect.forEach(candidates, (key) =>
      Crypto.verifyHmacSha256Hex(Redacted.value(key.secret), signingString(timestamp, parts, headers[IDEMPOTENCY_HEADER] ?? ""), signature),
    );
    if (!matches.includes(true)) return yield* new InvalidSignature({ reason: "mismatch" });
    return { keyId, signature };
  });
