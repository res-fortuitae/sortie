/**
 * Build and sign Linear `AgentSessionEvent` webhooks, exactly as Linear
 * delivers them (header `Linear-Signature` = hex HMAC-SHA256 of the raw body).
 *
 * A "stop" is delivered the way Linear does it: `action: "prompted"` with
 * `agentActivity.signal = "stop"`.
 *
 * The payload shape follows Linear's schema (`AgentSessionEventWebhookPayload`,
 * `AgentSessionWebhookPayload`, `AgentActivityWebhookPayload`, …); this is
 * enforced by `packages/integration-linear/test/schema.contract.test.ts`.
 * Linear's webhook issue payload has no labels; the fake GraphQL server serves
 * them (`FakeLinearState.issueLabels`).
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Crypto } from "@sortie/core";
import { randomId, randomUuid } from "./http.ts";
import { postSigned, sendWith, type SignedWebhook } from "./send.ts";

export type { SignedWebhook } from "./send.ts";

export type WebhookAction = "created" | "prompted" | "stop";

export interface AgentSessionEventOptions {
  readonly action: WebhookAction;
  readonly sessionId: string;
  readonly organizationId: string;
  /** Prompt text: the user's follow-up for `prompted`, issue description for `created`. */
  readonly text?: string;
  readonly team?: string;
  readonly identifier?: string;
  readonly title?: string;
  readonly issueId?: string;
  readonly appUserId?: string;
  readonly oauthClientId?: string;
  readonly creator?: { readonly id: string; readonly name: string; readonly email: string };
  /** The creator's comment a `created` session starts from, e.g. `@Sortie reviewer …`; absent for a delegation. */
  readonly comment?: string;
  readonly now?: number;
}

/** `UserChildWebhookPayload`. */
export interface WebhookUser {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly url: string;
  readonly avatarUrl?: string | null;
}

export interface AgentSessionEventPayload {
  readonly type: "AgentSessionEvent";
  readonly action: "created" | "prompted";
  readonly organizationId: string;
  readonly appUserId: string;
  readonly oauthClientId: string;
  readonly webhookId: string;
  readonly webhookTimestamp: number;
  readonly createdAt: string;
  readonly promptContext?: string;
  readonly agentSession: {
    readonly id: string;
    readonly type: string;
    readonly status: string;
    readonly appUserId: string;
    readonly organizationId: string;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly url: string;
    readonly issueId: string;
    readonly issue: {
      readonly id: string;
      readonly identifier: string;
      readonly title: string;
      readonly description: string;
      readonly url: string;
      readonly teamId: string;
      readonly team: { readonly id: string; readonly key: string; readonly name: string };
    };
    readonly commentId?: string;
    /** `CommentChildWebhookPayload`. */
    readonly comment?: { readonly id: string; readonly body: string; readonly userId: string; readonly issueId: string };
    readonly creatorId: string;
    readonly creator: WebhookUser;
  };
  readonly agentActivity?: {
    readonly id: string;
    readonly agentSessionId: string;
    /** `JSONObject` holding an `AgentActivityPromptContent`. */
    readonly content: { readonly type: "prompt"; readonly body: string };
    readonly signal?: "stop";
    readonly userId: string;
    readonly user: WebhookUser;
    readonly createdAt: string;
    readonly updatedAt: string;
  };
}

const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** What differs between two deliveries of the same event. */
interface Delivery {
  readonly now: number;
  readonly webhookId: string;
  readonly activityId: string;
}

const payloadOf = (options: AgentSessionEventOptions, { now, webhookId, activityId }: Delivery): AgentSessionEventPayload => {
  const createdAt = new Date(now).toISOString();
  const team = options.team ?? "ENG";
  const identifier = options.identifier ?? `${team}-1`;
  const title = options.title ?? "Add a line to AGENT_CHANGES.md";
  const issueId = options.issueId ?? `issue_${identifier.toLowerCase()}`;
  const creator = options.creator ?? { id: "user_fake_1", name: "Ada Lovelace", email: "ada@example.com" };
  const description =
    options.action === "created" ? (options.text ?? "Please append a line to AGENT_CHANGES.md.") : "Fake issue body.";
  const issueUrl = `https://linear.app/acme/issue/${identifier}`;
  const appUserId = options.appUserId ?? "app_user_fake";
  const user: WebhookUser = { ...creator, url: `https://linear.app/acme/profiles/${creator.id}`, avatarUrl: null };
  const base = {
    type: "AgentSessionEvent" as const,
    action: options.action === "stop" ? ("prompted" as const) : options.action,
    organizationId: options.organizationId,
    appUserId,
    oauthClientId: options.oauthClientId ?? "fake-linear-client",
    webhookId,
    webhookTimestamp: now,
    createdAt,
    agentSession: {
      id: options.sessionId,
      type: "commentThread",
      status: options.action === "created" ? "pending" : "active",
      appUserId,
      organizationId: options.organizationId,
      createdAt,
      updatedAt: createdAt,
      url: `https://linear.app/acme/agent/${options.sessionId}`,
      issueId,
      issue: {
        id: issueId,
        identifier,
        title,
        description,
        url: issueUrl,
        teamId: `team_${team.toLowerCase()}`,
        team: { id: `team_${team.toLowerCase()}`, key: team, name: team },
      },
      ...(options.comment === undefined
        ? {}
        : {
            commentId: `comment_${options.sessionId}`,
            comment: { id: `comment_${options.sessionId}`, body: options.comment, userId: creator.id, issueId },
          }),
      creatorId: creator.id,
      creator: user,
    },
  };
  if (options.action === "created") {
    return {
      ...base,
      promptContext:
        `<issue identifier="${escapeXml(identifier)}">\n<title>${escapeXml(title)}</title>\n` +
        `<description>${escapeXml(description)}</description>\n<team name="${escapeXml(team)}"/>\n</issue>`,
    };
  }
  const body = options.text ?? (options.action === "stop" ? "Stop" : "Please continue.");
  return {
    ...base,
    agentActivity: {
      id: activityId,
      agentSessionId: options.sessionId,
      content: { type: "prompt", body },
      ...(options.action === "stop" ? { signal: "stop" as const } : {}),
      userId: creator.id,
      user,
      createdAt,
      updatedAt: createdAt,
    },
  };
};

export const makeAgentSessionEvent = (options: AgentSessionEventOptions): Effect.Effect<AgentSessionEventPayload> =>
  Effect.gen(function* () {
    return payloadOf(options, {
      now: options.now ?? (yield* Clock.currentTimeMillis),
      webhookId: yield* randomId("webhook_", 8),
      activityId: yield* randomId("activity_", 8),
    });
  });

export const signAgentSessionEvent = (secret: string, options: AgentSessionEventOptions): Effect.Effect<SignedWebhook> =>
  Effect.gen(function* () {
    const body = JSON.stringify(yield* makeAgentSessionEvent(options));
    return {
      body,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "linear-signature": yield* Crypto.hmacSha256Hex(secret, body),
        "linear-delivery": yield* randomUuid,
        "linear-event": "AgentSessionEvent",
        "user-agent": "Linear-Webhook",
      },
    };
  });

export const deliverLinearWebhook = (
  url: string,
  secret: string,
  options: AgentSessionEventOptions,
): Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError, HttpClient.HttpClient> =>
  Effect.flatMap(signAgentSessionEvent(secret, options), (signed) => postSigned(url, signed));

// For code that is not an effect.
export const buildAgentSessionEvent = (options: AgentSessionEventOptions): AgentSessionEventPayload =>
  Effect.runSync(makeAgentSessionEvent(options));
export const signLinearWebhook = (secret: string, rawBody: string): Promise<string> =>
  Effect.runPromise(Crypto.hmacSha256Hex(secret, rawBody));
export const signedAgentSessionEvent = (secret: string, options: AgentSessionEventOptions): Promise<SignedWebhook> =>
  Effect.runPromise(signAgentSessionEvent(secret, options));
export const sendLinearWebhook = (url: string, secret: string, options: AgentSessionEventOptions): Promise<Response> =>
  sendWith(signAgentSessionEvent(secret, options), url);
