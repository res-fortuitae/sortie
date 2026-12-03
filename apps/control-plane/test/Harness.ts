import { SessionKey } from "@sortie/core";
import { GitHub, GitHubApp } from "@sortie/github";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import { EncryptionKey } from "../src/Config.ts";
import {
  type KvEntry,
  type KvRpc,
  type ObjectError,
  type ProxyGrant,
  Sessions,
  type SessionRpc,
  Tenants,
} from "../src/Rpc.ts";
import { tenantCalls } from "../src/Stubs.ts";
import { makeTenant } from "../src/Tenant.ts";

/** An in-memory `KvRpc` with the semantics of the Durable Object's. */
export const memoryKv: Effect.Effect<KvRpc<ObjectError>> = Effect.gen(function* () {
  const data = yield* Ref.make<ReadonlyMap<string, unknown>>(new Map());
  const entryOf = (map: ReadonlyMap<string, unknown>, name: string): KvEntry | null =>
    map.has(name) ? { name, value: structuredClone(map.get(name)) } : null;
  return {
    kvGet: (name) => Effect.map(Ref.get(data), (map) => entryOf(map, name)),
    kvList: (prefix, after, limit) =>
      Effect.map(Ref.get(data), (map) =>
        Array.from(map.keys())
          .filter((name) => name.startsWith(prefix) && (after === null || name > after))
          .sort()
          .slice(0, limit ?? undefined)
          .map((name) => ({ name, value: structuredClone(map.get(name)) })),
      ),
    kvWrite: (writes) =>
      Ref.update(data, (map) => {
        const next = new Map(map);
        for (const entry of writes) {
          if (entry._tag === "Put") next.set(entry.name, structuredClone(entry.value));
          else next.delete(entry.name);
        }
        return next;
      }),
    kvSwap: (name, current, next) =>
      Ref.modify(data, (map): readonly [boolean, ReadonlyMap<string, unknown>] =>
        JSON.stringify(map.get(name)) === JSON.stringify(current?.value)
          ? [true, new Map(map).set(name, structuredClone(next))]
          : [false, map],
      ),
  };
});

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
};

/** Sessions that know one bearer, `good`. */
export const layerSessionsGranting = (overrides: Partial<ProxyGrant> = {}): Layer.Layer<Sessions> =>
  layerSessionsOf(() => ({ authorize: (token) => Effect.succeed(token === "good" ? { ...grant, ...overrides } : null) }));

export const webRequest = (method: string, url: string, init: Omit<RequestInit, "method"> = {}) =>
  HttpServerRequest.fromWeb(new Request(url, { method, ...init }));

export const answer = <E, R>(handled: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  Effect.gen(function* () {
    const response = yield* handled;
    const web = HttpServerResponse.toWeb(response);
    return { status: web.status, headers: web.headers, text: yield* Effect.promise(() => web.text()) };
  });

/** An upstream in memory. */
export const layerUpstream = (
  reply: (request: HttpClientRequest.HttpClientRequest, url: URL) => Effect.Effect<Response>,
): Layer.Layer<HttpClient.HttpClient> =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      reply(request, url).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
    ),
  );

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
