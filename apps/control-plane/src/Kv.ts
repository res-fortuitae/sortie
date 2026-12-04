/** `DurableStore` over Durable Object storage, and over another object's RPC. */
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { DurableStore } from "@sortie/core";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { KvRpc, KvWrite } from "./Rpc.ts";

const { StoreError } = DurableStore;
type StoreError = DurableStore.StoreError;

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Platform failures are defects of the storage API; here they are errors. */
const guard = <A, E, R>(operation: string, key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, StoreError, R> =>
  effect.pipe(
    Effect.catchDefect((defect) => Effect.fail(new StoreError({ operation, key, message: message(defect) }))),
    Effect.mapError((error) =>
      error instanceof StoreError ? error : new StoreError({ operation, key, message: message(error) }),
    ),
  );

const decode = <A, I>(key: DurableStore.StoreKey<A, I>, value: unknown) =>
  Schema.decodeUnknownEffect(key.schema)(value).pipe(
    Effect.mapError((error) => new StoreError({ operation: "get", key: key.name, message: error.message })),
  );

const encodeWrites = (writes: ReadonlyArray<DurableStore.StoreWrite>): Effect.Effect<ReadonlyArray<KvWrite>, StoreError> =>
  Effect.forEach(writes, (entry): Effect.Effect<KvWrite, StoreError> =>
    entry._tag === "Remove"
      ? Effect.succeed({ _tag: "Remove", name: entry.name })
      : entry.encoded.pipe(
          Effect.map((value): KvWrite => ({ _tag: "Put", name: entry.name, value })),
          Effect.mapError((error) => new StoreError({ operation: "put", key: entry.name, message: error.message })),
        ),
  );

/** Attempts of one optimistic update before giving up. */
const MAX_SWAPS = 20;

/** A `DurableStore` over any key-value access (the calls may fail or die). */
export const storeOver = (kv: KvRpc): DurableStore.DurableStore => {
  const get: DurableStore.DurableStore["get"] = (key) =>
    guard("get", key.name, kv.kvGet(key.name)).pipe(
      Effect.flatMap((entry) => (entry === null ? Effect.succeedNone : Effect.asSome(decode(key, entry.value)))),
    );
  const write: DurableStore.DurableStore["write"] = (writes) =>
    encodeWrites(writes).pipe(
      Effect.flatMap((encoded) =>
        encoded.length === 0 ? Effect.void : guard("write", encoded.map((entry) => entry.name).join(","), kv.kvWrite(encoded)),
      ),
    );
  const list: DurableStore.DurableStore["list"] = (family, options) =>
    guard(
      "list",
      family.prefix,
      kv.kvList(
        family.prefix,
        options?.after === undefined ? null : `${family.prefix}${options.after}`,
        options?.limit ?? null,
      ),
    ).pipe(
      Effect.flatMap(
        Effect.forEach((entry) => {
          const suffix = entry.name.slice(family.prefix.length);
          return Effect.map(decode(family.key(suffix), entry.value), (value) => ({ suffix, value }));
        }),
      ),
    );
  return {
    get,
    list,
    write,
    modify: <A, I, B>(
      key: DurableStore.StoreKey<A, I>,
      f: (current: Option.Option<A>) => readonly [B, Option.Option<A>],
    ): Effect.Effect<B, StoreError> => {
      const attempt = (left: number): Effect.Effect<B, StoreError> =>
        Effect.gen(function* () {
          const entry = yield* guard("get", key.name, kv.kvGet(key.name));
          const current = entry === null ? Option.none<A>() : Option.some(yield* decode(key, entry.value));
          const [result, next] = f(current);
          if (Option.isNone(next)) return result;
          const encoded = yield* Schema.encodeEffect(key.schema)(next.value).pipe(
            Effect.mapError((error) => new StoreError({ operation: "put", key: key.name, message: error.message })),
          );
          if (yield* guard("modify", key.name, kv.kvSwap(key.name, entry, encoded))) return result;
          return left > 0
            ? yield* attempt(left - 1)
            : yield* new StoreError({ operation: "modify", key: key.name, message: "too much contention" });
        });
      return attempt(MAX_SWAPS);
    },
    removeAll: list(DurableStore.storeFamily("", Schema.Unknown)).pipe(
      Effect.flatMap((entries) => write(entries.map((entry) => ({ _tag: "Remove", name: entry.suffix }) as const))),
    ),
  };
};

type Storage = Cloudflare.DurableObjectState["Service"]["storage"];

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Key-value access to a Durable Object's own storage. */
export const kvOver = (storage: Storage): KvRpc => {
  const run = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A> =>
    effect.pipe(Effect.orDie, Effect.provide(RuntimeContext.phantom));
  return {
    kvGet: (name) =>
      run(storage.get<unknown>(name)).pipe(Effect.map((value) => (value === undefined ? null : { name, value }))),
    kvList: (prefix, after, limit) =>
      run(
        storage.list<unknown>({
          prefix,
          ...(after === null ? {} : { startAfter: after }),
          ...(limit === null ? {} : { limit }),
        }),
      ).pipe(Effect.map((entries) => Array.from(entries, ([name, value]) => ({ name, value })))),
    kvWrite: (writes) =>
      run(
        storage.transaction((txn) =>
          Effect.forEach(
            writes,
            (entry) => (entry._tag === "Put" ? txn.put(entry.name, entry.value) : txn.delete(entry.name)),
            { discard: true },
          ),
        ),
      ),
    kvSwap: (name, current, next) =>
      run(
        storage.transaction((txn) =>
          Effect.gen(function* () {
            const stored = yield* txn.get<unknown>(name);
            if (!sameJson(stored, current?.value)) return false;
            yield* txn.put(name, next);
            return true;
          }),
        ),
      ),
  };
};
