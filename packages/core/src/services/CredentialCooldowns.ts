/** Claude limits belong to a credential, so every session using it waits together. */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { remove, storeFamily, type DurableStore, type StoreError } from "./DurableStore.ts";

export const CLAUDE_CREDENTIAL = "claude";

export const Cooldown = Schema.Struct({
  /** Epoch ms. */
  until: Schema.Int,
  reason: Schema.String,
});
export type Cooldown = typeof Cooldown.Type;

export class CredentialCooldowns extends Context.Service<
  CredentialCooldowns,
  {
    /** The cooldown in force, if any. */
    readonly get: (credential: string) => Effect.Effect<Option.Option<Cooldown>, StoreError>;
    /** Never shortens a cooldown already in force. */
    readonly extend: (credential: string, cooldown: Cooldown) => Effect.Effect<void, StoreError>;
    /** The credential was replaced, or the owner knows better. */
    readonly clear: (credential: string) => Effect.Effect<void, StoreError>;
  }
>()("@sortie/core/CredentialCooldowns") {}

const COOLDOWNS = storeFamily("cooldown:", Cooldown);

export const makeCredentialCooldowns = (store: DurableStore): CredentialCooldowns["Service"] =>
  CredentialCooldowns.of({
    get: (credential) =>
      Effect.gen(function* () {
        const stored = yield* store.get(COOLDOWNS.key(credential));
        const now = yield* Clock.currentTimeMillis;
        return Option.filter(stored, (cooldown) => cooldown.until > now);
      }),
    extend: (credential, cooldown) =>
      store.modify(COOLDOWNS.key(credential), (current) => [
        undefined,
        Option.isSome(current) && current.value.until >= cooldown.until ? Option.none() : Option.some(cooldown),
      ]),
    clear: (credential) => store.write([remove(COOLDOWNS.key(credential))]),
  });
