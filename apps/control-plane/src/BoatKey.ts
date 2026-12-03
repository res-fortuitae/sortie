/** The hosts' own Boat key lives no longer than the one it was deployed with. */
import { ApiKey, type ApiKeyProps } from "@alchemy.run/boat";
import * as Binding from "alchemy/Binding";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** Enough to notice and deploy again. */
export const BOAT_KEY_WARNING_MS = 14 * 24 * 60 * 60 * 1000;

export class BoatKey extends Context.Service<
  BoatKey,
  { /** Epoch ms; `None`: never, or unknown. */ readonly expiresAt: Option.Option<number> }
>()("@sortie/control-plane/BoatKey") {}

/** Pure: what to tell the owner, if anything. */
export const boatKeyWarning = (expiresAt: Option.Option<number>, now: number): string | null => {
  if (Option.isNone(expiresAt) || expiresAt.value - now > BOAT_KEY_WARNING_MS) return null;
  const remedy = "Renew the Boat credentials you deploy with, then deploy again.";
  const date = new Date(expiresAt.value).toISOString().slice(0, 10);
  return expiresAt.value <= now
    ? `The Worker's Boat key expired on ${date}: no session can start. ${remedy}`
    : `The Worker's Boat key expires on ${date}; no session can start after that. ${remedy}`;
};

export const parseExpiry = (text: string | undefined): Option.Option<number> => {
  const at = Date.parse(text ?? "");
  return Number.isFinite(at) ? Option.some(at) : Option.none();
};

/** A plain value as an Output with no requirements (`asOutput` leaves them `any`). */
const plain = (value: string) => Output.asOutput(value) as Output.Output<string, never>;

/** Construction phase: binds the expiry of the key `bindBoat` mints as `keyId` with the same `scope`. */
export const bindKeyExpiry = (keyId: string, scope: ApiKeyProps) =>
  Effect.gen(function* () {
    const makeKey = yield* ApiKey;
    const host = yield* Binding.Host;
    let expiresAt = plain("");
    if (!globalThis.__ALCHEMY_RUNTIME__ && host !== undefined) {
      const key = yield* Namespace.push(host.LogicalId, makeKey(keyId, scope));
      expiresAt = Output.map(key.expiresAt ?? plain(""), (at) => at ?? "") as Output.Output<string, never>;
    }
    const bound = yield* Output.named(expiresAt, "BOAT_KEY_EXPIRES_AT").asEffect();
    return Effect.map(bound, parseExpiry);
  });
