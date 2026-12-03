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
import * as Effect from "effect/Effect";
import { Crypto } from "@sortie/core";
import { randomId } from "./http.ts";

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

export const buildAgentSessionEvent = (options: AgentSessionEventOptions): AgentSessionEventPayload => {
  const now = options.now ?? Date.now();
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
    webhookId: randomId("webhook_", 8),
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
      id: randomId("activity_", 8),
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

export const signLinearWebhook = (secret: string, rawBody: string): Promise<string> =>
  Effect.runPromise(Crypto.hmacSha256Hex(secret, rawBody));

export interface SignedWebhook {
  readonly body: string;
  readonly headers: Record<string, string>;
}

export const signedAgentSessionEvent = async (
  secret: string,
  options: AgentSessionEventOptions,
): Promise<SignedWebhook> => {
  const body = JSON.stringify(buildAgentSessionEvent(options));
  return {
    body,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "linear-signature": await signLinearWebhook(secret, body),
      "linear-delivery": crypto.randomUUID(),
      "linear-event": "AgentSessionEvent",
      "user-agent": "Linear-Webhook",
    },
  };
};

export const sendLinearWebhook = async (
  url: string,
  secret: string,
  options: AgentSessionEventOptions,
): Promise<Response> => {
  const signed = await signedAgentSessionEvent(secret, options);
  return fetch(url, { method: "POST", headers: signed.headers, body: signed.body });
};
