/**
 * Memory that outlives a Worker request. Only finished values are kept: workerd
 * cancels a request that waits for another one's work, and a request that is
 * broken off never finishes its own. Overlapping callers each do the work.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

/** The first success of `effect`, ever after. */
export const firstSuccess = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<Effect.Effect<A, E, R>> =>
  Effect.map(Ref.make(Option.none<A>()), (kept) =>
    Effect.flatMap(
      Ref.get(kept),
      Option.match({
        onSome: Effect.succeed,
        onNone: () =>
          Effect.flatMap(effect, (value) =>
            // Overtaken by another one: theirs, so that all callers have the same.
            Ref.modify(kept, (current) => {
              const first = Option.getOrElse(current, () => value);
              return [first, Option.some(first)];
            }),
          ),
      }),
    ),
  );

interface Entry<A> {
  readonly value: A;
  readonly freshUntil: number;
}

export interface CompletedCache<K, A, E, R> {
  readonly get: (key: K) => Effect.Effect<A, E, R>;
  /** Forget the values that match. */
  readonly forget: (matches: (value: A) => boolean) => Effect.Effect<void>;
}

/** At most `capacity` successes of `lookup`, the oldest forgotten first. */
export const makeCompletedCache = <K, A, E, R>(options: {
  readonly capacity: number;
  readonly keyOf: (key: K) => string;
  readonly lookup: (key: K) => Effect.Effect<A, E, R>;
  /** Epoch ms. */
  readonly freshUntil: (value: A, now: number) => number;
}): Effect.Effect<CompletedCache<K, A, E, R>> =>
  Effect.map(Ref.make<ReadonlyMap<string, Entry<A>>>(new Map()), (entries) => ({
    get: (key) =>
      Effect.gen(function* () {
        const name = options.keyOf(key);
        const known = (yield* Ref.get(entries)).get(name);
        if (known !== undefined && known.freshUntil > (yield* Clock.currentTimeMillis)) return known.value;
        const value = yield* options.lookup(key);
        const freshUntil = options.freshUntil(value, yield* Clock.currentTimeMillis);
        yield* Ref.update(entries, (current) => {
          const others = [...current].filter(([other]) => other !== name);
          return new Map([...others.slice(Math.max(0, others.length - options.capacity + 1)), [name, { value, freshUntil }]]);
        });
        return value;
      }),
    forget: (matches) =>
      Ref.update(entries, (current) => new Map([...current].filter(([, { value }]) => !matches(value)))),
  }));
