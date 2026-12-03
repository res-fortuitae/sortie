/** Every generated identifier and secret. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { toBase64Url } from "../Crypto.ts";

export class Ids extends Context.Service<
  Ids,
  {
    /** `ses_<ulid>`, lowercase and sortable. */
    readonly sessionId: Effect.Effect<string>;
    /** UUID of one outbound delivery attempt. */
    readonly deliveryId: Effect.Effect<string>;
    /** 256-bit bearer, base64url. */
    readonly sessionToken: Effect.Effect<Redacted.Redacted<string>>;
  }
>()("@sortie/core/Ids") {}

export const layerIds: Layer.Layer<Ids, never, SecureRandom.SecureRandom> = Layer.effect(
  Ids,
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    return Ids.of({
      sessionId: random.ulid.pipe(Effect.map((ulid) => `ses_${ulid.toLowerCase()}`)),
      deliveryId: random.uuidV4(),
      sessionToken: random.randomBytes(32).pipe(Effect.map((bytes) => Redacted.make(toBase64Url(bytes)))),
    });
  }),
);
