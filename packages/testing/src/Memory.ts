import { DurableStore, SessionStore } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/**
 * `DurableStore` over a map of JSON text: anything stored survives a real
 * round trip, and a non-JSON value fails like structured storage would.
 */
export const makeMemoryStore: Effect.Effect<DurableStore.DurableStore> = Effect.gen(function* () {
  const data = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const lock = yield* Semaphore.make(1);
  const Json = Schema.fromJsonString(Schema.Json);

  const failure = (operation: string, key: string) => (error: { readonly message: string }) =>
    new DurableStore.StoreError({ operation, key, message: error.message });

  const decode = <A, I>(key: DurableStore.StoreKey<A, I>, text: string) =>
    Schema.decodeEffect(Json)(text).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(key.schema)),
      Effect.mapError(failure("get", key.name)),
    );

  const read = <A, I>(key: DurableStore.StoreKey<A, I>) =>
    Ref.get(data).pipe(
      Effect.flatMap((map) => {
        const text = map.get(key.name);
        return text === undefined ? Effect.succeed(Option.none<A>()) : Effect.map(decode(key, text), Option.some);
      }),
    );

  type Entry = readonly [name: string, text: string | undefined];

  const write = (writes: ReadonlyArray<DurableStore.StoreWrite>): Effect.Effect<void, DurableStore.StoreError> =>
    Effect.forEach(writes, (entry): Effect.Effect<Entry, DurableStore.StoreError> =>
      entry._tag === "Remove"
        ? Effect.succeed([entry.name, undefined])
        : entry.encoded.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
            Effect.flatMap(Schema.encodeEffect(Json)),
            Effect.mapError(failure("put", entry.name)),
            Effect.map((text) => [entry.name, text] as const),
          ),
    ).pipe(
      Effect.flatMap((entries) =>
        Ref.update(data, (map) => {
          const next = new Map(map);
          for (const [name, text] of entries) {
            if (text === undefined) next.delete(name);
            else next.set(name, text);
          }
          return next;
        }),
      ),
    );

  return {
    get: read,
    list: (family, options) =>
      Ref.get(data).pipe(
        Effect.flatMap((map) => {
          const names = Array.from(map.keys())
            .filter((name) => name.startsWith(family.prefix))
            .filter((name) => options?.after === undefined || name > `${family.prefix}${options.after}`)
            .sort()
            .slice(0, options?.limit ?? Number.POSITIVE_INFINITY);
          return Effect.forEach(names, (name) => {
            const suffix = name.slice(family.prefix.length);
            return decode(family.key(suffix), map.get(name) ?? "null").pipe(
              Effect.map((value) => ({ suffix, value })),
            );
          });
        }),
      ),
    write: (writes) => lock.withPermits(1)(write(writes)),
    modify: (key, f) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const [result, next] = f(yield* read(key));
          if (Option.isSome(next)) yield* write([DurableStore.put(key, next.value)]);
          return result;
        }),
      ),
    removeAll: Ref.set(data, new Map()),
  };
});

/** A `SessionStore` whose alarm is only recorded; tests read it with `getAlarm`. */
export const layerSessionStoreMemory: Layer.Layer<SessionStore> = Layer.effect(
  SessionStore,
  Effect.gen(function* () {
    const store = yield* makeMemoryStore;
    const alarm = yield* Ref.make(Option.none<number>());
    return SessionStore.of({
      ...store,
      setAlarm: (at) => Ref.set(alarm, Option.fromNullishOr(at)),
      getAlarm: Ref.get(alarm),
    });
  }),
);
