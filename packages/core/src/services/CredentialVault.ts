/**
 * Credentials sealed at rest: the owner's Claude subscription token, MCP
 * bearers, and credentials that live only as long as one session.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Crypto from "../Crypto.ts";
import type { SessionKey } from "../SessionKey.ts";
import { put, remove, storeFamily, storeKey, type DurableStore, type StoreError } from "./DurableStore.ts";

export const ClaudeToken = Schema.Struct({
  token: Schema.RedactedFromValue(Schema.NonEmptyString),
  label: Schema.String,
  createdAt: Schema.Int,
  /** Epoch ms; `null`: unknown (a bootstrap token). */
  expiresAt: Schema.NullOr(Schema.Int),
});
export type ClaudeToken = typeof ClaudeToken.Type;

/** A per-session MCP credential; `url` when the session also brings the endpoint. */
export const SessionMcpCredential = Schema.Struct({
  bearer: Schema.RedactedFromValue(Schema.NonEmptyString),
  url: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^https:\/\//))),
});
export type SessionMcpCredential = typeof SessionMcpCredential.Type;

/** Nothing usable is stored. */
export class MissingCredential extends Schema.TaggedError<MissingCredential>()("MissingCredential", {
  credential: Schema.String,
}) {}

export class CredentialExpired extends Schema.TaggedError<CredentialExpired>()("CredentialExpired", {
  credential: Schema.String,
  expiredAt: Schema.Int,
}) {}

/** Cannot be unsealed: the encryption key changed. */
export class CredentialUnreadable extends Schema.TaggedError<CredentialUnreadable>()("CredentialUnreadable", {
  credential: Schema.String,
}) {}

export class CredentialVault extends Context.Service<
  CredentialVault,
  {
    readonly claudeToken: Effect.Effect<
      ClaudeToken,
      MissingCredential | CredentialExpired | CredentialUnreadable | StoreError
    >;
    readonly setClaudeToken: (token: ClaudeToken) => Effect.Effect<void, StoreError>;
    readonly clearClaudeToken: Effect.Effect<void, StoreError>;
    /** A named MCP bearer of the registry. */
    readonly mcpSecret: (
      name: string,
    ) => Effect.Effect<Redacted.Redacted<string>, MissingCredential | CredentialUnreadable | StoreError>;
    readonly setMcpSecret: (name: string, secret: Redacted.Redacted<string>) => Effect.Effect<void, StoreError>;
    readonly clearMcpSecret: (name: string) => Effect.Effect<void, StoreError>;
    readonly sessionMcp: (
      sessionKey: SessionKey,
      server: string,
    ) => Effect.Effect<SessionMcpCredential, MissingCredential | CredentialUnreadable | StoreError>;
    readonly setSessionMcp: (
      sessionKey: SessionKey,
      server: string,
      credential: SessionMcpCredential,
    ) => Effect.Effect<void, StoreError>;
    /** Forget everything that belonged to the session. */
    readonly removeSession: (sessionKey: SessionKey) => Effect.Effect<void, StoreError>;
  }
>()("@sortie/core/CredentialVault") {}

export interface VaultOptions {
  readonly encryptionKey: Redacted.Redacted<string>;
  /** Used until a token is stored. */
  readonly bootstrapClaudeToken: Option.Option<Redacted.Redacted<string>>;
  /** Used for names that have no stored secret. */
  readonly bootstrapMcpSecrets: Readonly<Record<string, Redacted.Redacted<string>>>;
}

const Sealed = Schema.String;
const CLAUDE = storeKey("vault:claude", Sealed);
const MCP = storeFamily("vault:mcp:", Sealed);
const sessionFamily = (sessionKey: SessionKey) => storeFamily(`vault:session:${sessionKey}:`, Sealed);

const ClaudeTokenJson = Schema.fromJsonString(ClaudeToken);
const SessionMcpJson = Schema.fromJsonString(SessionMcpCredential);
const McpSecretJson = Schema.fromJsonString(Schema.RedactedFromValue(Schema.NonEmptyString));

export const makeCredentialVault = (store: DurableStore, options: VaultOptions): CredentialVault["Service"] => {
  const key = Redacted.value(options.encryptionKey);

  const seal = <A>(schema: Schema.ConstraintCodec<A, string>, value: A) =>
    Schema.encodeEffect(schema)(value).pipe(
      // The codecs above cannot fail to encode a decoded value.
      Effect.orDie,
      Effect.flatMap((text) => Crypto.seal(key, text)),
    );

  const open = <A>(credential: string, schema: Schema.ConstraintCodec<A, string>, sealed: string) =>
    Crypto.open(key, sealed).pipe(
      Effect.flatMap(Schema.decodeEffect(schema)),
      Effect.mapError(() => new CredentialUnreadable({ credential })),
    );

  const missing = (credential: string) => new MissingCredential({ credential });

  return CredentialVault.of({
    claudeToken: Effect.gen(function* () {
      const credential = "claude";
      const stored = yield* store.get(CLAUDE);
      if (Option.isNone(stored)) {
        if (Option.isNone(options.bootstrapClaudeToken)) return yield* missing(credential);
        return { token: options.bootstrapClaudeToken.value, label: "bootstrap", createdAt: 0, expiresAt: null };
      }
      const token = yield* open(credential, ClaudeTokenJson, stored.value);
      const now = yield* Clock.currentTimeMillis;
      if (token.expiresAt !== null && token.expiresAt <= now) {
        return yield* new CredentialExpired({ credential, expiredAt: token.expiresAt });
      }
      return token;
    }),
    setClaudeToken: (token) =>
      seal(ClaudeTokenJson, token).pipe(Effect.flatMap((sealed) => store.write([put(CLAUDE, sealed)]))),
    clearClaudeToken: store.write([remove(CLAUDE)]),
    mcpSecret: (name) =>
      Effect.gen(function* () {
        const stored = yield* store.get(MCP.key(name));
        if (Option.isSome(stored)) return yield* open(`mcp:${name}`, McpSecretJson, stored.value);
        const bootstrap = Object.hasOwn(options.bootstrapMcpSecrets, name) ? options.bootstrapMcpSecrets[name] : undefined;
        return bootstrap ?? (yield* missing(`mcp:${name}`));
      }),
    setMcpSecret: (name, secret) =>
      seal(McpSecretJson, secret).pipe(Effect.flatMap((sealed) => store.write([put(MCP.key(name), sealed)]))),
    clearMcpSecret: (name) => store.write([remove(MCP.key(name))]),
    sessionMcp: (sessionKey, server) =>
      Effect.gen(function* () {
        const stored = yield* store.get(sessionFamily(sessionKey).key(server));
        const credential = `session-mcp:${server}`;
        if (Option.isNone(stored)) return yield* missing(credential);
        return yield* open(credential, SessionMcpJson, stored.value);
      }),
    setSessionMcp: (sessionKey, server, credential) =>
      seal(SessionMcpJson, credential).pipe(
        Effect.flatMap((sealed) => store.write([put(sessionFamily(sessionKey).key(server), sealed)])),
      ),
    removeSession: (sessionKey) =>
      Effect.gen(function* () {
        const family = sessionFamily(sessionKey);
        const entries = yield* store.list(family);
        if (entries.length > 0) yield* store.write(entries.map((entry) => remove(family.key(entry.suffix))));
      }),
  });
};
