import { layerTriggerAllowlist } from "@sortie/core";
import type { TriggerAllowlist } from "@sortie/core";
import type * as Layer from "effect/Layer";

export const allowing = (...userIds: ReadonlyArray<string>): Layer.Layer<TriggerAllowlist> =>
  layerTriggerAllowlist({
    linear: { organizationIds: ["org-1"], userIds },
    slack: { teamIds: [], userIds: [] },
    github: { userIds: [], repositoryIds: [], installationIds: [] },
    http: { userIds: [] },
  });
