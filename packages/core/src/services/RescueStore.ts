/** Work a session could not push, kept until the owner fetched it. */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RescueKind, RescueRef } from "../Handoff.ts";
import type { SessionKey } from "../SessionKey.ts";

export class RescueTooLarge extends Schema.TaggedError<RescueTooLarge>()("RescueTooLarge", {
  bytes: Schema.Int,
  maxBytes: Schema.Int,
}) {}

export class RescueNotFound extends Schema.TaggedError<RescueNotFound>()("RescueNotFound", {
  key: Schema.String,
}) {}

export class RescueUnavailable extends Schema.TaggedError<RescueUnavailable>()("RescueUnavailable", {
  operation: Schema.String,
  message: Schema.String,
}) {}

export interface PutRescue {
  readonly sessionKey: SessionKey;
  readonly kind: RescueKind;
  readonly headSha: string | null;
  readonly data: Uint8Array;
}

/** Content-addressed within the session, so a retried upload is idempotent. */
export const rescueKey = (sessionKey: SessionKey, kind: RescueKind, sha256: string): string =>
  `rescue/${sessionKey}/${sha256.slice(0, 32)}.${kind === "git-bundle" ? "bundle" : "patch"}`;

export class RescueStore extends Context.Service<
  RescueStore,
  {
    readonly put: (options: PutRescue) => Effect.Effect<RescueRef, RescueTooLarge | RescueUnavailable>;
    readonly get: (key: string) => Effect.Effect<Uint8Array, RescueNotFound | RescueUnavailable>;
    readonly list: (sessionKey: SessionKey) => Effect.Effect<ReadonlyArray<string>, RescueUnavailable>;
    readonly removeSession: (sessionKey: SessionKey) => Effect.Effect<void, RescueUnavailable>;
  }
>()("@sortie/core/RescueStore") {}
