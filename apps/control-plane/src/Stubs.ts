/** `Sessions` and `Tenants` over Durable Object namespaces. */
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { DurableStore, tenantKey } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type CallError, MalformedCall, type ObjectError, ObjectUnreachable, Sessions, type SessionRpc, Tenants, type TenantRpc } from "./Rpc.ts";

/** A failure the object did not declare is the transport's, or a bug of the object's. */
export const toCallError =
  (object: "session" | "tenant", method: string) =>
  (error: unknown): CallError =>
    error instanceof DurableStore.StoreError || error instanceof MalformedCall
      ? error
      : new ObjectUnreachable({ object, method });

/** The namespace is `undefined` at plan time: nothing is looked up before a call is made. */
const caller =
  <Stub>(object: "session" | "tenant", stub: () => Stub) =>
  <A>(method: string, use: (stub: Stub) => Effect.Effect<A, ObjectError>): Effect.Effect<A, CallError> =>
    Effect.suspend(() => use(stub())).pipe(Effect.mapError(toCallError(object, method)));

export const sessionCalls = (stub: () => SessionRpc<ObjectError>): SessionRpc => {
  const call = caller("session", stub);
  return {
    start: (event, origin) => call("start", (s) => s.start(event, origin)),
    prompt: (event, credentials) => call("prompt", (s) => s.prompt(event, credentials)),
    stop: (event) => call("stop", (s) => s.stop(event)),
    resume: () => call("resume", (s) => s.resume()),
    status: () => call("status", (s) => s.status()),
    events: (after, limit) => call("events", (s) => s.events(after, limit)),
    authorize: (token) => call("authorize", (s) => s.authorize(token)),
    audit: (calls) => call("audit", (s) => s.audit(calls)),
    sweep: () => call("sweep", (s) => s.sweep()),
  };
};

export const tenantCalls = (stub: () => TenantRpc<ObjectError>): TenantRpc => {
  const call = caller("tenant", stub);
  return {
    kvGet: (name) => call("kvGet", (t) => t.kvGet(name)),
    kvList: (prefix, after, limit) => call("kvList", (t) => t.kvList(prefix, after, limit)),
    kvWrite: (writes) => call("kvWrite", (t) => t.kvWrite(writes)),
    kvSwap: (name, current, next) => call("kvSwap", (t) => t.kvSwap(name, current, next)),
    getInstall: () => call("getInstall", (t) => t.getInstall()),
    saveInstall: (install) => call("saveInstall", (t) => t.saveInstall(install)),
    saveInstallGrant: (grant) => call("saveInstallGrant", (t) => t.saveInstallGrant(grant)),
    setWorkspaceModelKey: (key) => call("setWorkspaceModelKey", (t) => t.setWorkspaceModelKey(key)),
    setUserModelKey: (userId, key) => call("setUserModelKey", (t) => t.setUserModelKey(userId, key)),
    resolveModelKey: (userId) => call("resolveModelKey", (t) => t.resolveModelKey(userId)),
    getGitHub: (userId) => call("getGitHub", (t) => t.getGitHub(userId)),
    saveGitHub: (userId, link) => call("saveGitHub", (t) => t.saveGitHub(userId, link)),
    saveGitHubGrant: (userId, grant) => call("saveGitHubGrant", (t) => t.saveGitHubGrant(userId, grant)),
    clearGitHub: (userId) => call("clearGitHub", (t) => t.clearGitHub(userId)),
    beginRefresh: (subject, ttlMs) => call("beginRefresh", (t) => t.beginRefresh(subject, ttlMs)),
    endRefresh: (subject) => call("endRefresh", (t) => t.endRefresh(subject)),
    status: () => call("status", (t) => t.status()),
    userStatus: (userId) => call("userStatus", (t) => t.userStatus(userId)),
  };
};

type Namespace<Shape> = Pick<Cloudflare.DurableObject<Shape>, "getByName">;

export const layerSessionStubs = (namespace: Namespace<SessionRpc<ObjectError>>): Layer.Layer<Sessions> =>
  Layer.succeed(Sessions, { get: (key) => sessionCalls(() => namespace.getByName(key)) });

export const layerTenantStubs = (namespace: Namespace<TenantRpc<ObjectError>>): Layer.Layer<Tenants> =>
  Layer.succeed(Tenants, {
    get: (source, tenantId) => tenantCalls(() => namespace.getByName(tenantKey(source, tenantId))),
  });
