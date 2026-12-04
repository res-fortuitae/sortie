/**
 * Durable key-value state as the engine sees it: typed keys, atomic
 * multi-writes. A Durable Object's storage is one implementation, a map the
 * other; everything stateful (outbox, idempotency, vault) is written once on
 * top of it.
 */
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A key and the codec of its value. Values are stored encoded, never as class instances. */
export interface StoreKey<A, I = unknown> {
  readonly name: string;
  readonly schema: Schema.ConstraintCodec<A, I>;
}

export const storeKey = <A, I>(name: string, schema: Schema.ConstraintCodec<A, I>): StoreKey<A, I> => ({ name, schema });

/** Keys sharing a prefix, listed in key order. */
export interface StoreFamily<A, I = unknown> {
  readonly prefix: string;
  readonly schema: Schema.ConstraintCodec<A, I>;
  readonly key: (suffix: string) => StoreKey<A, I>;
}

export const storeFamily = <A, I>(prefix: string, schema: Schema.ConstraintCodec<A, I>): StoreFamily<A, I> => ({
  prefix,
  schema,
  key: (suffix) => storeKey(`${prefix}${suffix}`, schema),
});

export type StoreWrite =
  | { readonly _tag: "Put"; readonly name: string; readonly encoded: Effect.Effect<unknown, Schema.SchemaError> }
  | { readonly _tag: "Remove"; readonly name: string };

export const put = <A, I>(key: StoreKey<A, I>, value: A): StoreWrite => ({
  _tag: "Put",
  name: key.name,
  encoded: Schema.encodeEffect(key.schema)(value),
});
export const remove = <A, I>(key: StoreKey<A, I>): StoreWrite => ({ _tag: "Remove", name: key.name });

/** Stored data that no longer matches its codec, or a storage failure. */
export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  operation: Schema.String,
  key: Schema.String,
  message: Schema.String,
}) {}

export interface ListOptions {
  /** Only suffixes strictly after this one. */
  readonly after?: string;
  readonly limit?: number;
}

export interface DurableStore {
  readonly get: <A, I>(key: StoreKey<A, I>) => Effect.Effect<Option.Option<A>, StoreError>;
  readonly list: <A, I>(
    family: StoreFamily<A, I>,
    options?: ListOptions,
  ) => Effect.Effect<ReadonlyArray<{ readonly suffix: string; readonly value: A }>, StoreError>;
  /** Every write happens, or none. */
  readonly write: (writes: ReadonlyArray<StoreWrite>) => Effect.Effect<void, StoreError>;
  /**
   * Atomic read-modify-write of one key: `f` is pure and runs with no other
   * write between the read and the put. `None` leaves the key untouched.
   */
  readonly modify: <A, I, B>(
    key: StoreKey<A, I>,
    f: (current: Option.Option<A>) => readonly [B, Option.Option<A>],
  ) => Effect.Effect<B, StoreError>;
  readonly removeAll: Effect.Effect<void, StoreError>;
}
