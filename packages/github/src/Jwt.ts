/**
 * GitHub App JWT (RS256) using WebCrypto only, so it runs unchanged in
 * workerd, Bun and Node. No `node:crypto`, no `Buffer`.
 */
import * as Effect from "effect/Effect";
import { Crypto } from "@sortie/core";
import { GitHubError } from "./Errors.ts";

const encoder = new TextEncoder();

const PKCS1_HINT =
  "GITHUB_APP_PRIVATE_KEY is a PKCS#1 key (BEGIN RSA PRIVATE KEY); WebCrypto needs PKCS#8. " +
  "Convert it with: openssl pkcs8 -topk8 -nocrypt -in app.private-key.pem -out app.pkcs8.pem";

/** Decode a PEM `PRIVATE KEY` block into DER bytes, rejecting PKCS#1 with a hint. */
export const pemToPkcs8Der = (pem: string): Effect.Effect<Uint8Array, GitHubError> =>
  Effect.gen(function* () {
    // Env vars often carry literal "\n" sequences instead of newlines.
    const text = pem.replace(/\\n/g, "\n").trim();
    if (text.includes("BEGIN RSA PRIVATE KEY")) {
      return yield* new GitHubError({ operation: "appJwt", kind: "configuration", message: PKCS1_HINT });
    }
    const match = /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/.exec(text);
    if (!match || match[1] === undefined) {
      return yield* new GitHubError({
        operation: "appJwt", kind: "configuration",
        message: "GITHUB_APP_PRIVATE_KEY is not a PKCS#8 PEM (expected -----BEGIN PRIVATE KEY-----)",
      });
    }
    const base64 = match[1].replace(/\s+/g, "");
    return yield* Effect.try({
      try: () => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
      catch: () => new GitHubError({ operation: "appJwt", kind: "configuration", message: "GITHUB_APP_PRIVATE_KEY has invalid base64" }),
    });
  });

export const importAppKey = (pem: string): Effect.Effect<CryptoKey, GitHubError> =>
  pemToPkcs8Der(pem).pipe(
    Effect.flatMap((der) =>
      Effect.tryPromise({
        try: () =>
          crypto.subtle.importKey(
            "pkcs8",
            der as BufferSource,
            { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            false,
            ["sign"],
          ),
        catch: (cause) =>
          new GitHubError({ operation: "appJwt", kind: "configuration", message: `cannot import GitHub App private key: ${String(cause)}` }),
      }),
    ),
  );

const b64urlJson = (value: unknown) => Crypto.toBase64Url(encoder.encode(JSON.stringify(value)));

/** Sign an App JWT: `iat = now-60`, `exp = now+540`, `iss = appId`. */
export const signAppJwt = (
  key: CryptoKey,
  appId: string,
  nowMs: number,
): Effect.Effect<string, GitHubError> => {
  const now = Math.floor(nowMs / 1000);
  const signingInput = `${b64urlJson({ alg: "RS256", typ: "JWT" })}.${b64urlJson({
    iat: now - 60,
    exp: now + 540,
    iss: appId,
  })}`;
  return Effect.tryPromise({
    try: () => crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(signingInput)),
    catch: (cause) => new GitHubError({ operation: "appJwt", kind: "configuration", message: `cannot sign App JWT: ${String(cause)}` }),
  }).pipe(Effect.map((sig) => `${signingInput}.${Crypto.toBase64Url(new Uint8Array(sig))}`));
};
