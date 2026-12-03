/** Only the owner may start, prompt or stop a session. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { OwnerSettings } from "../Settings.ts";

/** Who did it, and where; every id is the platform's own. */
export type TriggerActor =
  | { readonly source: "linear"; readonly organizationId: string; readonly userId: string; readonly isBot: boolean }
  | { readonly source: "slack"; readonly teamId: string; readonly userId: string; readonly isBot: boolean }
  | {
      readonly source: "github";
      readonly userId: string;
      readonly repositoryId: string;
      readonly installationId: string;
      readonly isPrivate: boolean;
      readonly isBot: boolean;
    }
  | { readonly source: "http"; readonly keyId: string; readonly userId: string };

export const TriggerRefusal = Schema.Literals(["bot", "not_configured", "user", "place", "public_repository"]);
export type TriggerRefusal = typeof TriggerRefusal.Type;

export class TriggerNotAllowed extends Schema.TaggedError<TriggerNotAllowed>()("TriggerNotAllowed", {
  source: Schema.String,
  userId: Schema.String,
  reason: TriggerRefusal,
}) {}

/**
 * An empty list of users never means any user, nor an empty list of Slack
 * teams any team; another empty list of places means any place.
 */
const inPlace = (allowed: ReadonlyArray<string>, id: string) => allowed.length === 0 || allowed.includes(id);

const user = (allowed: ReadonlyArray<string>, id: string): TriggerRefusal | null =>
  allowed.length === 0 ? "not_configured" : allowed.includes(id) ? null : "user";

/** `null`: allowed. */
export const refuseTrigger = (owner: OwnerSettings, actor: TriggerActor): TriggerRefusal | null => {
  switch (actor.source) {
    case "linear":
      if (actor.isBot) return "bot";
      if (!inPlace(owner.linear.organizationIds, actor.organizationId)) return "place";
      return user(owner.linear.userIds, actor.userId);
    case "slack":
      if (actor.isBot) return "bot";
      if (owner.slack.teamIds.length === 0) return "not_configured";
      if (!owner.slack.teamIds.includes(actor.teamId)) return "place";
      return user(owner.slack.userIds, actor.userId);
    case "github":
      if (actor.isBot) return "bot";
      if (!actor.isPrivate) return "public_repository";
      if (!inPlace(owner.github.repositoryIds, actor.repositoryId)) return "place";
      if (!inPlace(owner.github.installationIds, actor.installationId)) return "place";
      return user(owner.github.userIds, actor.userId);
    case "http":
      // The signing key is the authentication; the requester list is an optional second check.
      return inPlace(owner.http.userIds, actor.userId) ? null : "user";
  }
};

export class TriggerAllowlist extends Context.Service<
  TriggerAllowlist,
  { readonly check: (actor: TriggerActor) => Effect.Effect<void, TriggerNotAllowed> }
>()("@sortie/core/TriggerAllowlist") {}

export const layerTriggerAllowlist = (owner: OwnerSettings): Layer.Layer<TriggerAllowlist> =>
  Layer.succeed(TriggerAllowlist, {
    check: (actor) => {
      const reason = refuseTrigger(owner, actor);
      return reason === null
        ? Effect.void
        : Effect.fail(new TriggerNotAllowed({ source: actor.source, userId: actor.userId, reason }));
    },
  });
