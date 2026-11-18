/**
 * Type-level contract: the fake's `AgentSessionEvent` builder output is
 * assignable to the official SDK type `AgentSessionEventWebhookPayload`
 * (`@linear/sdk/webhooks`, v102), and uses no keys the SDK type lacks (at
 * every nesting level we emit). Checked by `tsc -b apps/fakes`; the runtime
 * test only makes `bun test` load it.
 *
 * One documented difference: the SDK types the top-level `createdAt` as its
 * `DateTime` scalar, which the generated client maps to `Date`
 * (`Scalars["DateTime"]: Date`). On the wire it is an ISO-8601 string, and the
 * SDK's own `LinearWebhookClient.parseData` returns plain `JSON.parse` output
 * (no reviving), so handlers receive a string at runtime. We therefore check
 * against `Wire<Sdk>` = the SDK type with `createdAt: string`. (Nested
 * `createdAt`/`updatedAt` on child payloads are typed `String` already.)
 */
import { expect, test } from "bun:test";
import type { AgentSessionEventWebhookPayload } from "@linear/sdk/webhooks";
import { buildAgentSessionEvent, type AgentSessionEventPayload, type WebhookUser } from "../src/linear-webhook.ts";

/** The SDK type as delivered over HTTP (DateTime scalars are JSON strings). */
type Wire<T> = Omit<T, "createdAt"> & { createdAt: string };
type Sdk = Wire<AgentSessionEventWebhookPayload>;
// Pin the difference: if the SDK ever types it as string, this fails and `Wire` can go.
export type _CreatedAtIsDate = Assert<Exclude<AgentSessionEventWebhookPayload["createdAt"], Date>>;
type NonNull<T> = Exclude<T, null | undefined>;
type Assert<T extends never> = T;
type SdkSession = Sdk["agentSession"];
type SdkActivity = NonNull<Sdk["agentActivity"]>;
type SdkIssue = NonNull<SdkSession["issue"]>;
type SdkUser = NonNull<SdkSession["creator"]>;

/** `never` iff `Ours` has no keys outside `Theirs` (`__typename` is SDK-only). */
type ExtraKeys<Ours, Theirs> = Exclude<keyof Ours, keyof Theirs>;

export type _NoExtraTop = Assert<ExtraKeys<AgentSessionEventPayload, Sdk>>;
export type _NoExtraSession = Assert<ExtraKeys<AgentSessionEventPayload["agentSession"], SdkSession>>;
export type _NoExtraIssue = Assert<ExtraKeys<AgentSessionEventPayload["agentSession"]["issue"], SdkIssue>>;
export type _NoExtraTeam = Assert<ExtraKeys<AgentSessionEventPayload["agentSession"]["issue"]["team"], SdkIssue["team"]>>;
export type _NoExtraActivity = Assert<ExtraKeys<NonNull<AgentSessionEventPayload["agentActivity"]>, SdkActivity>>;
export type _NoExtraUser = Assert<ExtraKeys<WebhookUser, SdkUser>>;

// Assignability (the real check): every builder result is an SDK payload.
const asSdk = (p: AgentSessionEventPayload): Sdk => p;

test("fake AgentSessionEvent payloads are SDK AgentSessionEventWebhookPayloads", () => {
  for (const action of ["created", "prompted", "stop"] as const) {
    const payload: Sdk = asSdk(buildAgentSessionEvent({ action, sessionId: "s", organizationId: "o" }));
    expect(payload.type).toBe("AgentSessionEvent");
    expect(typeof payload.webhookTimestamp).toBe("number");
  }
});
