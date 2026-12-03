/** A tenant's credentials, sealed, over any key-value store. */
import { Crypto, DurableStore, type OAuthGrant } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { storeOver } from "./Kv.ts";
import { type KvRpc, type ModelKey, type ObjectError, TenantGitHubLink, TenantInstall, type TenantRpc } from "./Rpc.ts";

const { put, remove, StoreError, storeFamily, storeKey } = DurableStore;
type StoreError = DurableStore.StoreError;

interface SealedKey<A> {
  readonly at: DurableStore.StoreKey<string>;
  readonly codec: Schema.ConstraintCodec<A, string>;
}

const sealed = <A>(name: string, codec: Schema.ConstraintCodec<A, string>): SealedKey<A> => ({
  at: storeKey(name, Schema.String),
  codec,
});
const KeyJson = Schema.fromJsonString(Schema.NonEmptyString);
const InstallJson = Schema.fromJsonString(TenantInstall);
const LinkJson = Schema.fromJsonString(TenantGitHubLink);

const INSTALL = sealed("install", InstallJson);
const WORKSPACE_KEY = sealed("model:workspace", KeyJson);
const userKey = (userId: string) => sealed(`model:user:${userId}`, KeyJson);
const gitHub = (userId: string) => sealed(`github:${userId}`, LinkJson);
const LEASES = storeFamily("lease:", Schema.Int);

export const makeTenant = (kv: KvRpc<ObjectError>, encryptionKey: Redacted.Redacted<string>): TenantRpc<ObjectError> => {
  const store = storeOver(kv);
  const secret = Redacted.value(encryptionKey);

  const get = <A>(key: SealedKey<A>): Effect.Effect<A | null, StoreError> =>
    Effect.gen(function* () {
      const text = yield* store.get(key.at);
      if (Option.isNone(text)) return null;
      const value = yield* Crypto.open(secret, text.value).pipe(
        Effect.flatMap(Schema.decodeEffect(key.codec)),
        Effect.option,
      );
      if (Option.isNone(value)) yield* Effect.logError(`tenant: cannot read ${key.at.name} (encryption key rotated?)`);
      return Option.getOrNull(value);
    });
  const set = <A>(key: SealedKey<A>, value: A | null): Effect.Effect<void, StoreError> =>
    value === null
      ? store.write([remove(key.at)])
      : Schema.encodeEffect(key.codec)(value).pipe(
          Effect.mapError((error) => new StoreError({ operation: "put", key: key.at.name, message: error._tag })),
          Effect.flatMap((text) => Crypto.seal(secret, text)),
          Effect.flatMap((text) => store.write([put(key.at, text)])),
        );
  const has = <A>(key: SealedKey<A>) => store.get(key.at).pipe(Effect.map(Option.isSome));

  return {
    ...kv,
    getInstall: () => get(INSTALL),
    saveInstall: (install) => set(INSTALL, install),
    saveInstallGrant: (grant: OAuthGrant) =>
      get(INSTALL).pipe(Effect.flatMap((current) => set(INSTALL, { tenantName: current?.tenantName ?? "", grant }))),
    setWorkspaceModelKey: (key) => set(WORKSPACE_KEY, key),
    setUserModelKey: (userId, key) => set(userKey(userId), key),
    resolveModelKey: (userId) =>
      Effect.gen(function* () {
        const own = yield* get(userKey(userId));
        if (own !== null) return { key: own, origin: "user" } satisfies ModelKey;
        const workspace = yield* get(WORKSPACE_KEY);
        return workspace === null ? null : ({ key: workspace, origin: "workspace" } satisfies ModelKey);
      }),
    getGitHub: (userId) => get(gitHub(userId)),
    saveGitHub: (userId, link) => set(gitHub(userId), link),
    saveGitHubGrant: (userId, grant) =>
      get(gitHub(userId)).pipe(
        Effect.flatMap((current) => (current === null ? Effect.void : set(gitHub(userId), { ...current, grant }))),
      ),
    clearGitHub: (userId) => set(gitHub(userId), null),
    beginRefresh: (subject, ttlMs) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        return yield* store.modify(LEASES.key(subject), (until) =>
          Option.isSome(until) && until.value > now ? [false, Option.none()] : [true, Option.some(now + ttlMs)],
        );
      }),
    endRefresh: (subject) => store.write([remove(LEASES.key(subject))]),
    status: () =>
      Effect.gen(function* () {
        const install = yield* get(INSTALL);
        return {
          installed: install !== null,
          tenantName: install?.tenantName ?? null,
          hasWorkspaceKey: yield* has(WORKSPACE_KEY),
        };
      }),
    userStatus: (userId) =>
      Effect.gen(function* () {
        const link = yield* get(gitHub(userId));
        return {
          hasPersonalKey: yield* has(userKey(userId)),
          hasWorkspaceKey: yield* has(WORKSPACE_KEY),
          github: link?.identity ?? null,
        };
      }),
  };
};
