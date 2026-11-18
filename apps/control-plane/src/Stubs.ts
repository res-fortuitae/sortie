/**
 * Typed lookups from Durable Object namespaces to the plain RPC interfaces in
 * `Rpc.ts`.
 *
 * Alchemy types a stub as the object's own method shape, which carries the
 * callee-side `RuntimeContext` requirement of storage calls. Callers never
 * need that service (a stub call is a native RPC promise), so `RpcOf` drops
 * the requirement; the `_check*` functions below prove at compile time that
 * each Durable Object still implements its interface.
 */
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { tenantKey } from "@sortie/core";
import type * as Effect from "effect/Effect";
import type RegistryDO from "./RegistryDO.ts";
import { REGISTRY_NAME } from "./RegistryDO.ts";
import type { RegistryRpc, SessionRpc, TenantRpc } from "./Rpc.ts";
import type TenantDO from "./TenantDO.ts";
import type { TenantLookup } from "./Tokens.ts";

/** A Durable Object's method shape as seen through a stub. */
export type RpcOf<Shape> = {
  readonly [K in keyof Shape]: Shape[K] extends (...args: infer A) => Effect.Effect<infer R, infer E, any>
    ? (...args: A) => Effect.Effect<R, E>
    : never;
};

/**
 * Resolved lazily, per method call: namespaces are `undefined` at plan time
 * (construction phases run during `alchemy plan` too), so `getByName` must
 * not be called until a method is actually invoked at runtime.
 */
const stub = <Shape>(namespace: Cloudflare.DurableObject<Shape>, name: string): RpcOf<Shape> =>
  new Proxy({} as RpcOf<Shape>, {
    get: (_target, method) => {
      if (typeof method !== "string" || method === "then") return undefined;
      return (...args: ReadonlyArray<unknown>) =>
        (namespace.getByName(name) as unknown as Record<string, (...a: ReadonlyArray<unknown>) => unknown>)[method]!(
          ...args,
        );
    },
  });

export const _checkTenant = (shape: RpcOf<TenantDO>): TenantRpc => shape;
export const _checkRegistry = (shape: RpcOf<RegistryDO>): RegistryRpc => shape;

export const tenantLookup =
  (namespace: Cloudflare.DurableObject<TenantDO>): TenantLookup =>
  (source, tenantId) =>
    stub(namespace, tenantKey(source, tenantId));

export const registryStub = (namespace: Cloudflare.DurableObject<RegistryDO>): RegistryRpc =>
  stub(namespace, REGISTRY_NAME);

/** Generic so `SessionDO.ts` can use it without importing itself. */
export const sessionLookup =
  <Shape extends SessionRpcLike>(namespace: Cloudflare.DurableObject<Shape>) =>
  (key: string): SessionRpc =>
    stub(namespace, key) as SessionRpc;

type SessionRpcLike = { readonly [K in keyof SessionRpc]: (...args: Parameters<SessionRpc[K]>) => Effect.Effect<unknown, unknown, any> };
