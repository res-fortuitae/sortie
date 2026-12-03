/** A key-value store in another object, as its RPC surface. */
import type * as Effect from "effect/Effect";

/** A stored value, or nothing. Values are JSON. */
export interface KvEntry {
  readonly name: string;
  readonly value: unknown;
}

export type KvWrite =
  | { readonly _tag: "Put"; readonly name: string; readonly value: unknown }
  | { readonly _tag: "Remove"; readonly name: string };

/** Enough of a key-value store to be a `DurableStore` from afar. */
export interface KvRpc<E> {
  readonly kvGet: (name: string) => Effect.Effect<KvEntry | null, E>;
  readonly kvList: (prefix: string, after: string | null, limit: number | null) => Effect.Effect<ReadonlyArray<KvEntry>, E>;
  /** All or nothing. */
  readonly kvWrite: (writes: ReadonlyArray<KvWrite>) => Effect.Effect<void, E>;
  /** Put `next` if the entry still is `current`. */
  readonly kvSwap: (name: string, current: KvEntry | null, next: unknown) => Effect.Effect<boolean, E>;
}
