/**
 * Singleton Durable Object (`REGISTRY_NAME`) listing every live session VM.
 * The cron sweeper compares it with the listed Boat sandboxes to find orphans.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import type { RegistryEntry } from "./Rpc.ts";

export const REGISTRY_NAME = "global";

const PREFIX = "vm:";

export default class RegistryDO extends Cloudflare.DurableObject<RegistryDO>()(
  "RegistryDO",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      return {
        register: (entry: RegistryEntry) => state.storage.put(`${PREFIX}${entry.sessionKey}`, entry),
        unregister: (sessionKey: string) => state.storage.delete(`${PREFIX}${sessionKey}`).pipe(Effect.asVoid),
        list: () =>
          state.storage
            .list<RegistryEntry>({ prefix: PREFIX })
            .pipe(Effect.map((entries): ReadonlyArray<RegistryEntry> => Array.from(entries.values()))),
      };
    });
  }),
) {}
