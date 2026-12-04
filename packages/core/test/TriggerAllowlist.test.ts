import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import {
  layerTriggerAllowlist,
  type OwnerSettings,
  refuseTrigger,
  TriggerAllowlist,
  type TriggerActor,
} from "../src/index.ts";

const none: OwnerSettings = {
  linear: { organizationIds: [], userIds: [] },
  slack: { teamIds: [], userIds: [] },
  github: { userIds: [], repositoryIds: [], installationIds: [] },
  http: { userIds: [] },
};
const owner: OwnerSettings = {
  linear: { organizationIds: ["org"], userIds: ["u"] },
  slack: { teamIds: ["T1"], userIds: ["U1"] },
  github: { userIds: ["1"], repositoryIds: ["10"], installationIds: [] },
  http: { userIds: ["me"] },
};
const slack = { source: "slack", teamId: "T1", userId: "U1", isBot: false } as const;
const github = {
  source: "github",
  userId: "1",
  repositoryId: "10",
  installationId: "5",
  isPrivate: true,
  isBot: false,
} as const;
const linear = { source: "linear", organizationId: "org", userId: "u", isBot: false } as const;

describe("refuseTrigger", () => {
  test("the owner is allowed", () => {
    for (const actor of [slack, github, linear, { source: "http", keyId: "k", userId: "me" }] satisfies TriggerActor[]) {
      expect(refuseTrigger(owner, actor)).toBeNull();
    }
  });

  test("an empty list allows nobody", () => {
    for (const actor of [slack, github, linear]) expect(refuseTrigger(none, actor)).toBe("not_configured");
  });

  test("no Slack team is any team", () => {
    expect(refuseTrigger({ ...owner, slack: { teamIds: [], userIds: ["U1"] } }, slack)).toBe("not_configured");
  });

  test("bots, strangers, other places and public repositories are refused", () => {
    expect(refuseTrigger(owner, { ...slack, isBot: true })).toBe("bot");
    expect(refuseTrigger(owner, { ...slack, userId: "U2" })).toBe("user");
    expect(refuseTrigger(owner, { ...slack, teamId: "T2" })).toBe("place");
    expect(refuseTrigger(owner, { ...github, repositoryId: "11" })).toBe("place");
    expect(refuseTrigger(owner, { ...github, isPrivate: false })).toBe("public_repository");
    expect(refuseTrigger(owner, { ...linear, organizationId: "other" })).toBe("place");
    expect(refuseTrigger(owner, { source: "http", keyId: "k", userId: "x" })).toBe("user");
  });

  test("the service fails with the reason", async () => {
    const error = await Effect.runPromise(
      TriggerAllowlist.pipe(
        Effect.flatMap((allowlist) => allowlist.check({ ...slack, userId: "U2" })),
        Effect.flip,
        Effect.provide(layerTriggerAllowlist(owner)),
      ),
    );
    expect(error).toMatchObject({ _tag: "TriggerNotAllowed", source: "slack", userId: "U2", reason: "user" });
  });
});
