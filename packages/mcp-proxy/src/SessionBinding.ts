/**
 * `Mcp-Session-Id` as the VM sees it: the upstream's id with a MAC over the
 * sortie session, the server and the endpoint, so an id taken from one session
 * is useless in another. Stateless: nothing to store or clean up.
 */
import { Crypto, type McpServerName, type SessionKey } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

export interface BindingScope {
  readonly sessionKey: SessionKey;
  readonly server: McpServerName;
  readonly endpoint: string;
}

/** The spec's visible ASCII, bounded. */
const UPSTREAM_ID = /^[\x21-\x7e]{1,512}$/;
const BOUND_ID = /^([A-Za-z0-9_-]{1,700})\.([0-9a-f]{64})$/;

const message = (scope: BindingScope, encoded: string): string =>
  JSON.stringify(["sortie-mcp-session", scope.sessionKey, scope.server, scope.endpoint, encoded]);

/** `None`: the upstream's id is not one the spec allows. */
export const bind = (
  key: Redacted.Redacted<string>,
  scope: BindingScope,
  upstreamId: string,
): Effect.Effect<Option.Option<string>> => {
  if (!UPSTREAM_ID.test(upstreamId)) return Effect.succeedNone;
  const encoded = Encoding.encode(upstreamId);
  return Crypto.hmacSha256Hex(Redacted.value(key), message(scope, encoded)).pipe(
    Effect.map((mac) => Option.some(`${encoded}.${mac}`)),
  );
};

/** `None`: not an id bound to this scope. */
export const unbind = (
  key: Redacted.Redacted<string>,
  scope: BindingScope,
  boundId: string,
): Effect.Effect<Option.Option<string>> => {
  const [, encoded, mac] = BOUND_ID.exec(boundId) ?? [];
  if (encoded === undefined || mac === undefined) return Effect.succeedNone;
  return Crypto.verifyHmacSha256Hex(Redacted.value(key), message(scope, encoded), mac).pipe(
    Effect.map((valid) => (valid ? Result.getSuccess(Encoding.decodeString(encoded)) : Option.none())),
  );
};
