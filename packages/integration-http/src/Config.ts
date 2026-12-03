import type { HttpKey } from "@sortie/client";
import * as ConfigParts from "@sortie/core/ConfigParts";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface HttpSettings {
  /** Live signing keys; the first one signs callbacks. Never empty. */
  readonly keys: readonly [HttpKey, ...ReadonlyArray<HttpKey>];
  /** Hosts callbacks may be posted to; empty allows none. */
  readonly callbackHosts: ReadonlyArray<string>;
  /** Longest chain of sessions requesting sessions. */
  readonly maxDepth: number;
}

/** Key id used for `HTTP_INTEGRATION_SECRET`. */
export const DEFAULT_HTTP_KEY_ID = "default";

export const DEFAULT_MAX_DEPTH = 3;
/** No setting allows a longer chain. */
export const MAX_DEPTH = 10;

const Depth = Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: MAX_DEPTH }));

/** In order of preference: the first one signs callbacks. */
const HttpKeys = Schema.Array(
  Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)),
    secret: Schema.RedactedFromValue(Schema.NonEmptyString),
  }),
);

/** `None`: no key, so the API is closed. */
export const HttpConfig: Config.Config<Option.Option<HttpSettings>> = Config.all({
  single: ConfigParts.whenConfigured(["HTTP_INTEGRATION_SECRET"], ConfigParts.secret("HTTP_INTEGRATION_SECRET")),
  keys: ConfigParts.secretJson("HTTP_API_KEYS", HttpKeys),
  callbackHosts: ConfigParts.list("HTTP_CALLBACK_HOSTS"),
  maxDepth: ConfigParts.text("HTTP_MAX_DEPTH").pipe(
    Config.flatMap((value) =>
      Option.isSome(value) ? Config.schema(Depth, "HTTP_MAX_DEPTH") : Config.succeed(DEFAULT_MAX_DEPTH),
    ),
  ),
}).pipe(
  Config.map(({ single, keys, callbackHosts, maxDepth }) => {
    const [first, ...rest]: ReadonlyArray<HttpKey> = [
      ...Option.getOrElse(keys, () => []),
      ...Option.toArray(single).map((secret) => ({ id: DEFAULT_HTTP_KEY_ID, secret })),
    ];
    return first === undefined
      ? Option.none()
      : Option.some({ keys: [first, ...rest], callbackHosts, maxDepth } satisfies HttpSettings);
  }),
);
