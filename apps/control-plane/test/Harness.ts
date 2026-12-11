import { type KvEntry, type KvRpc, SessionKey } from "@sortie/core";
import { GitHub, GitHubApp } from "@sortie/github";
import { makeMemoryStore, memoryKv } from "@sortie/testing";
import { BranchLeaseStore, type BranchLeaseStoreShape, makeBranchLeaseStore } from "../src/BranchLeases.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import { EncryptionKey } from "../src/Config.ts";
import { type ObjectError, type ProxyGrant, Sessions, type SessionRpc, Tenants } from "../src/Rpc.ts";
import { tenantCalls } from "../src/Stubs.ts";
import { makeTenant } from "../src/Tenant.ts";

const unused = () => Effect.die(new Error("not used by this test"));

export const sessionRpc = (overrides: Partial<SessionRpc>): SessionRpc => ({
  start: unused,
  prompt: unused,
  stop: unused,
  resume: unused,
  status: unused,
  events: unused,
  authorize: unused,
  audit: unused,
  sweep: unused,
  ...overrides,
});

export const layerSessionsOf = (rpc: (key: SessionKey) => Partial<SessionRpc>): Layer.Layer<Sessions> =>
  Layer.succeed(Sessions, { get: (key) => sessionRpc(rpc(key)) });

export const ENCRYPTION_KEY = Redacted.make("test-encryption-key");
export const layerKey = Layer.succeed(EncryptionKey, { key: ENCRYPTION_KEY });

/** Real tenants over memory. */
export const layerTenantsMemory: Layer.Layer<Tenants> = Layer.effect(
  Tenants,
  Effect.gen(function* () {
    const kv = yield* memoryKv;
    const under = (prefix: string): KvRpc<ObjectError> => {
      const inside = (entry: KvEntry) => ({ ...entry, name: entry.name.slice(prefix.length) });
      return {
        kvGet: (name) => Effect.map(kv.kvGet(prefix + name), (entry) => entry && inside(entry)),
        kvList: (of, after, limit) =>
          Effect.map(kv.kvList(prefix + of, after === null ? null : prefix + after, limit), (all) => all.map(inside)),
        kvWrite: (writes) => kv.kvWrite(writes.map((write) => ({ ...write, name: prefix + write.name }))),
        kvSwap: (name, current, next) =>
          kv.kvSwap(prefix + name, current === null ? null : { ...current, name: prefix + name }, next),
      };
    };
    return {
      get: (source, tenantId) => tenantCalls(() => makeTenant(under(`${source}/${tenantId}/`), ENCRYPTION_KEY)),
    };
  }),
);

export const grant: ProxyGrant = {
  sessionKey: SessionKey.make("s1"),
  source: "linear",
  tenantId: "t1",
  requesterId: "u1",
  agent: "coder",
  auth: "api_key",
  repo: { owner: "acme", name: "app" },
  branch: "agent/eng-1",
  push: true,
  costUsd: 0,
  maxBudgetUsd: 1,
  mcp: {},
  depth: 0,
  leaseGeneration: 1,
};

/** The head the branch of `grant` is at when its lease is taken. */
export const LEASED_HEAD = "1".repeat(40);

/** Branch leases over memory; by default `grant`'s session holds its branch at generation 1, head `LEASED_HEAD`. */
export const layerLeases = (
  setup: (store: BranchLeaseStoreShape) => Effect.Effect<unknown, unknown> = (store) =>
    store.acquire({ repo: grant.repo, branch: grant.branch, holder: grant.sessionKey, expectedHead: LEASED_HEAD }),
): Layer.Layer<BranchLeaseStore> =>
  Layer.effect(
    BranchLeaseStore,
    Effect.gen(function* () {
      const store = makeBranchLeaseStore(yield* makeMemoryStore);
      yield* Effect.orDie(setup(store));
      return store;
    }),
  );

/** Sessions that know one bearer, `good`. */
export const layerSessionsGranting = (overrides: Partial<ProxyGrant> = {}): Layer.Layer<Sessions> =>
  layerSessionsOf(() => ({ authorize: (token) => Effect.succeed(token === "good" ? { ...grant, ...overrides } : null) }));

export const layerGitHubOf = (overrides: Partial<GitHub["Service"]> = {}): Layer.Layer<GitHub> =>
  Layer.mock(GitHub, {
    installationToken: () => Effect.succeed({ token: "ghs_app", expiresAt: 0 }),
    userAuthorizeUrl: ({ redirectUri, state }) => `https://github.test/authorize?redirect_uri=${redirectUri}&state=${state}`,
    gitRemote: ({ owner, name }) => `https://github.test/${owner}/${name}.git`,
    ...overrides,
  });

/** Tokens GitHub refused are kept. */
export const layerGitHubAppOf = (refused: Ref.Ref<ReadonlyArray<string>>): Layer.Layer<GitHubApp> =>
  Layer.mock(GitHubApp, {
    settings: {
      appId: "1",
      appSlug: "sortie",
      privateKey: Redacted.make("pem"),
      clientId: "c",
      clientSecret: Redacted.make("s"),
      apiUrl: "https://api.github.test",
      webUrl: "https://github.test",
      gitUrl: "https://github.test",
    },
    transport: { call: unused, send: unused },
    rejected: (token) => Ref.update(refused, (all) => [...all, token]),
  });
