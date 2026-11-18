/**
 * Build and sign Linear `AgentSessionEvent` webhooks, exactly as Linear
 * delivers them (header `Linear-Signature` = hex HMAC-SHA256 of the raw body).
 *
 * A "stop" is delivered the way Linear does it: `action: "prompted"` with
 * `agentActivity.signal = "stop"`.
 */
import * as Effect from "effect/Effect";
import { Crypto } from "@lca/core";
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
  readonly now?: number;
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
    readonly status: string;
    readonly issueId: string;
    readonly issue: {
      readonly id: string;
      readonly identifier: string;
      readonly title: string;
      readonly description: string;
      readonly url: string;
      readonly team: { readonly key: string };
    };
    readonly creator: { readonly id: string; readonly name: string; readonly email: string; readonly url: string };
  };
  readonly agentActivity?: {
    readonly id: string;
    readonly agentSessionId: string;
    readonly body: string;
    readonly content: { readonly type: "prompt"; readonly body: string };
    readonly signal?: "stop";
    readonly userId: string;
    readonly createdAt: string;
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
  const base = {
    type: "AgentSessionEvent" as const,
    action: options.action === "stop" ? ("prompted" as const) : options.action,
    organizationId: options.organizationId,
    appUserId: options.appUserId ?? "app_user_fake",
    oauthClientId: options.oauthClientId ?? "fake-linear-client",
    webhookId: randomId("webhook_", 8),
    webhookTimestamp: now,
    createdAt,
    agentSession: {
      id: options.sessionId,
      status: options.action === "created" ? "pending" : "active",
      issueId,
      issue: { id: issueId, identifier, title, description, url: issueUrl, team: { key: team } },
      creator: { ...creator, url: `https://linear.app/acme/profiles/${creator.id}` },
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
      body,
      content: { type: "prompt", body },
      ...(options.action === "stop" ? { signal: "stop" as const } : {}),
      userId: creator.id,
      createdAt,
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
