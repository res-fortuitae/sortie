import type { TenantRpc, KvEntry, SessionRpc } from "../src/Rpc.ts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { KvRpc } from "../src/Rpc.ts";

/** An in-memory `KvRpc` with the semantics of the Durable Object's. */
export const memoryKv: Effect.Effect<KvRpc> = Effect.gen(function* () {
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

export type { TenantRpc };
