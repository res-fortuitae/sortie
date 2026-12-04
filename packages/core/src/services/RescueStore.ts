/** Work a session could not push, kept until the owner fetched it. */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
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

/** The upload broke off, or was not as long as declared: nothing is stored. */
export class RescueInterrupted extends Schema.TaggedError<RescueInterrupted>()("RescueInterrupted", {
  reason: Schema.String,
}) {}

export interface PutRescue {
  readonly sessionKey: SessionKey;
  readonly kind: RescueKind;
  readonly headSha: string | null;
  /** Of this upload alone; nothing overwrites another. */
  readonly id: string;
  readonly bytes: number;
  readonly data: Stream.Stream<Uint8Array, RescueInterrupted>;
}

export interface RescueObject {
  readonly bytes: number;
  readonly data: Stream.Stream<Uint8Array, RescueUnavailable>;
}

export const rescueKey = (sessionKey: SessionKey, kind: RescueKind, id: string): string =>
  `rescue/${sessionKey}/${id}.${kind === "git-bundle" ? "bundle" : "patch"}`;

export class RescueStore extends Context.Service<
  RescueStore,
  {
    readonly put: (options: PutRescue) => Effect.Effect<RescueRef, RescueInterrupted | RescueTooLarge | RescueUnavailable>;
    readonly get: (key: string) => Effect.Effect<RescueObject, RescueNotFound | RescueUnavailable>;
    readonly list: (sessionKey: SessionKey) => Effect.Effect<ReadonlyArray<string>, RescueUnavailable>;
    readonly removeSession: (sessionKey: SessionKey) => Effect.Effect<void, RescueUnavailable>;
  }
>()("@sortie/core/RescueStore") {}
