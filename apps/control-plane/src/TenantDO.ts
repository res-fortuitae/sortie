/**
 * One Durable Object per tenant (workspace), named `tenantKey(source, id)`.
 *
 * Holds every credential of the tenant, sealed at rest with
 * `Crypto.seal(settings.encryptionKey)`:
 *   - the app install grant + tenant name,
 *   - the workspace Anthropic key and per-user Anthropic keys,
 *   - per-user GitHub grants + identity.
 * Also coordinates the tenant's concurrency slots and token-refresh leases.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Crypto, loadSettings } from "@sortie/core";
import type { OAuthGrant } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type {
  GitHubIdentity,
  ModelKey,
  TenantGitHubLink,
  TenantInstall,
  TenantStatus,
  UserStatus,
} from "./Rpc.ts";
import { takeSlot } from "./Slots.ts";

const K = {
  install: "install",
  workspaceKey: "model:workspace",
  userKey: (userId: string) => `model:user:${userId}`,
  github: (userId: string) => `github:${userId}`,
  slots: "slots",
  lease: (subject: string) => `lease:${subject}`,
} as const;

export default class TenantDO extends Cloudflare.DurableObject<TenantDO>()(
  "TenantDO",
  Effect.gen(function* () {
    const settings = yield* loadSettings;
    const state = yield* Cloudflare.DurableObjectState;

    return Effect.gen(function* () {
      const secret = Redacted.value(settings.encryptionKey);
      const storage = state.storage;

      const getSealed = <A>(key: string) =>
        Effect.gen(function* () {
          const sealed = yield* storage.get<string>(key);
          if (sealed === undefined) return null;
          const plain = yield* Crypto.open(secret, sealed).pipe(Effect.result);
          if (plain._tag === "Failure") {
            yield* Effect.logError(`TenantDO: cannot decrypt ${key} (encryption key rotated?)`);
            return null;
          }
          return JSON.parse(plain.success) as A;
        });

      const putSealed = (key: string, value: unknown) =>
        Crypto.seal(secret, JSON.stringify(value)).pipe(Effect.flatMap((sealed) => storage.put(key, sealed)));

      const getSlots = storage.get<Record<string, number>>(K.slots).pipe(Effect.map((s) => s ?? {}));

      const resolveModelKey = (userId: string) =>
        Effect.gen(function* () {
          const user = yield* getSealed<string>(K.userKey(userId));
          if (user) return { key: user, origin: "user" } satisfies ModelKey;
          const workspace = yield* getSealed<string>(K.workspaceKey);
          if (workspace) return { key: workspace, origin: "workspace" } satisfies ModelKey;
          return null;
        });

      const rpc = {
        getInstall: () => getSealed<TenantInstall>(K.install),
        saveInstall: (install: TenantInstall) => putSealed(K.install, install),
        saveInstallGrant: (grant: OAuthGrant) =>
          Effect.gen(function* () {
            const current = yield* getSealed<TenantInstall>(K.install);
            yield* putSealed(K.install, { tenantName: current?.tenantName ?? "", grant } satisfies TenantInstall);
          }),
        setWorkspaceModelKey: (key: string | null) =>
          key ? putSealed(K.workspaceKey, key) : storage.delete(K.workspaceKey).pipe(Effect.asVoid),
        setUserModelKey: (userId: string, key: string | null) =>
          key ? putSealed(K.userKey(userId), key) : storage.delete(K.userKey(userId)).pipe(Effect.asVoid),
        resolveModelKey,
        getGitHub: (userId: string) => getSealed<TenantGitHubLink>(K.github(userId)),
        saveGitHub: (userId: string, link: TenantGitHubLink) => putSealed(K.github(userId), link),
        saveGitHubGrant: (userId: string, grant: OAuthGrant) =>
          Effect.gen(function* () {
            const current = yield* getSealed<TenantGitHubLink>(K.github(userId));
            if (current) yield* putSealed(K.github(userId), { ...current, grant } satisfies TenantGitHubLink);
          }),
        clearGitHub: (userId: string) => storage.delete(K.github(userId)).pipe(Effect.asVoid),
        acquireSlot: (sessionKey: string, max: number) =>
          Effect.gen(function* () {
            const next = takeSlot(yield* getSlots, sessionKey, max, Date.now());
            yield* storage.put(K.slots, next.slots);
            return next.granted;
          }),
        releaseSlot: (sessionKey: string) =>
          Effect.gen(function* () {
            const slots = { ...(yield* getSlots) };
            if (!(sessionKey in slots)) return;
            delete slots[sessionKey];
            yield* storage.put(K.slots, slots);
          }),
        beginRefresh: (subject: string, ttlMs: number) =>
          Effect.gen(function* () {
            const now = Date.now();
            const until = yield* storage.get<number>(K.lease(subject));
            if (until !== undefined && until > now) return false;
            yield* storage.put(K.lease(subject), now + ttlMs);
            return true;
          }),
        endRefresh: (subject: string) => storage.delete(K.lease(subject)).pipe(Effect.asVoid),
        status: () =>
          Effect.gen(function* () {
            const install = yield* getSealed<TenantInstall>(K.install);
            const workspace = yield* storage.get<string>(K.workspaceKey);
            return {
              installed: install !== null,
              tenantName: install?.tenantName ?? null,
              hasWorkspaceKey: workspace !== undefined,
              activeSessions: Object.keys(yield* getSlots),
            } satisfies TenantStatus;
          }),
        userStatus: (userId: string) =>
          Effect.gen(function* () {
            const personal = yield* storage.get<string>(K.userKey(userId));
            const workspace = yield* storage.get<string>(K.workspaceKey);
            const link = yield* getSealed<TenantGitHubLink>(K.github(userId));
            return {
              hasPersonalKey: personal !== undefined,
              hasWorkspaceKey: workspace !== undefined,
              github: link ? (link.identity satisfies GitHubIdentity) : null,
            } satisfies UserStatus;
          }),
      };
      return rpc;
    });
  }),
) {}
