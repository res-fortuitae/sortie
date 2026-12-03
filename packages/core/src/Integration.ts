/**
 * The integration seam. Linear is one implementation; Slack, GitHub Issues,
 * Jira… are added by writing another `Integration` and listing its Layer in
 * the control plane's `Integrations.ts`. Nothing in the session engine imports an
 * integration directly.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { InboundEvent, SessionStarted } from "./Domain.ts";
import type { SessionEvent, SessionEventBody } from "./Handoff.ts";
import type { SessionRef } from "./SessionKey.ts";

/** A webhook as received at the edge, already buffered. */
export interface InboundRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: string;
}

/** An immediate answer to a webhook (challenges, slash commands, pings). */
export interface InboundResponse {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

export class InvalidWebhook extends Schema.TaggedError<InvalidWebhook>()("InvalidWebhook", {
  reason: Schema.String,
  /** Absent: treated as an authentication failure. */
  code: Schema.optionalKey(Schema.Literals(["unauthenticated", "stale", "malformed", "unavailable"])),
}) {}

export class IntegrationError extends Schema.TaggedError<IntegrationError>()("IntegrationError", {
  integration: Schema.String,
  message: Schema.String,
  /** Worth another attempt. Absent: unknown, treated as retryable. */
  retryable: Schema.optionalKey(Schema.Boolean),
  retryAfterMs: Schema.optionalKey(Schema.Finite),
  /** The receiver wants nothing more from this session (HTTP 410, deleted thread). */
  gone: Schema.optionalKey(Schema.Boolean),
}) {}

export interface Link {
  readonly label: string;
  readonly url: string;
}

/** How the engine talks back to the human, in the source app's own terms. */
export interface Reporter {
  readonly thought: (text: string, options?: { readonly ephemeral?: boolean }) => Effect.Effect<void, IntegrationError>;
  readonly action: (action: string, parameter: string, result?: string) => Effect.Effect<void, IntegrationError>;
  /** A final answer for the current turn. */
  readonly response: (markdown: string) => Effect.Effect<void, IntegrationError>;
  readonly error: (markdown: string) => Effect.Effect<void, IntegrationError>;
  /**
   * Ask the human to link an account / add a credential. Integrations without
   * a native auth prompt fall back to a plain message with the link.
   */
  readonly requestAuth: (prompt: {
    readonly url: string;
    readonly providerName: string;
    readonly body: string;
    readonly userId?: string;
  }) => Effect.Effect<void, IntegrationError>;
  readonly addLink: (link: Link) => Effect.Effect<void, IntegrationError>;
}

export interface ReporterContext extends SessionRef {
  /** The `meta` the integration attached to `SessionStarted`. */
  readonly meta: Readonly<Record<string, string>>;
}

export interface Integration {
  /** Route segment and `source` value, e.g. `linear` → `/hooks/linear`. */
  readonly id: string;
  /** It has no webhook: `/hooks/<id>` does not exist. */
  readonly outboundOnly?: true;
  /** Verify + decode a webhook. Unknown/irrelevant events decode to `[]`. */
  readonly decode: (request: InboundRequest) => Effect.Effect<ReadonlyArray<InboundEvent>, InvalidWebhook>;
  /**
   * Called at the edge once the event is queued, so slow app deadlines
   * (Linear: first activity within 10s) are met before any VM boots. Its own
   * failure is only logged.
   */
  readonly acknowledge: (event: SessionStarted) => Effect.Effect<void, IntegrationError>;
  /**
   * Optional, best-effort enrichment run in the queue consumer (off the
   * webhook's response deadline), e.g. fetching labels for routing. Never fails.
   */
  readonly enrich?: (event: SessionStarted) => Effect.Effect<SessionStarted>;
  readonly reporter: (context: ReporterContext) => Reporter;
  /**
   * The app's unique id of this delivery (`Linear-Delivery`, `event_id`,
   * `X-GitHub-Delivery`), read after `decode` verified the request. It may be
   * unsigned, so the signed body counts as well: a repeat of either is dropped.
   */
  readonly deliveryId?: (request: InboundRequest) => string | undefined;
  /**
   * Answer the webhook in place of the default acknowledgement. Verifies the
   * request itself. `null`: no special answer; go on with `decode`.
   */
  readonly respond?: (request: InboundRequest) => Effect.Effect<InboundResponse | null, InvalidWebhook>;
  /**
   * Deliver one outbound event (at least once; `event.seq` dedupes). Absent:
   * {@link reportEvent} over `reporter`.
   */
  readonly deliver?: (event: SessionEvent, context: ReporterContext) => Effect.Effect<void, IntegrationError>;
  /** How to name an agent here, added to the refusal of an unknown one. Markdown. */
  readonly usage?: string;
}

/** An OAuth2 token grant as stored by the control plane (times in epoch ms). */
export const OAuthGrant = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.optionalKey(Schema.String),
  expiresAt: Schema.optionalKey(Schema.Finite),
  refreshTokenExpiresAt: Schema.optionalKey(Schema.Finite),
  scope: Schema.optionalKey(Schema.String),
});
export type OAuthGrant = typeof OAuthGrant.Type;

/** An app's install flow (OAuth), mounted at `/integrations/<id>/…`. */
export interface InstallFlow {
  /** URL to send an admin to in order to install the app. */
  readonly authorizeUrl: (options: { readonly redirectUri: string; readonly state: string }) => string;
  /** Exchange the OAuth `code`; returns the tenant that was installed and its grant. */
  readonly complete: (options: {
    readonly redirectUri: string;
    readonly code: string;
  }) => Effect.Effect<
    { readonly tenantId: string; readonly tenantName: string; readonly grant: OAuthGrant },
    IntegrationError
  >;
  /** Refresh an expiring grant. */
  readonly refresh: (refreshToken: string) => Effect.Effect<OAuthGrant, IntegrationError>;
}

/**
 * Access to a tenant's app credentials, implemented by the control plane
 * (TenantDO). Handles refresh + serialization so integrations never do.
 */
export class TenantTokens extends Context.Service<
  TenantTokens,
  {
    /** A valid (refreshed if needed) access token for the tenant's install. */
    readonly accessToken: (source: string, tenantId: string) => Effect.Effect<string, IntegrationError>;
  }
>()("TenantTokens") {}

/** Registry of every enabled integration, keyed by id. */
export class Integrations extends Context.Service<
  Integrations,
  {
    readonly get: (id: string) => Integration | undefined;
    readonly all: ReadonlyArray<Integration>;
  }
>()("Integrations") {}

export const makeIntegrations = (integrations: ReadonlyArray<Integration>) => {
  const byId = new Map(integrations.map((i) => [i.id, i] as const));
  return { get: (id: string) => byId.get(id), all: integrations };
};

const summaryOf = (summary: string, fallback: string) => (summary.trim().length > 0 ? summary : fallback);

/** The default rendering of an outbound event on a `Reporter`. */
export const reportEvent = (reporter: Reporter, body: SessionEventBody): Effect.Effect<void, IntegrationError> => {
  switch (body._tag) {
    case "Thought":
      return reporter.thought(body.text, { ephemeral: body.ephemeral });
    case "Action":
      return body.result === undefined
        ? reporter.action(body.tool, body.parameter)
        : reporter.action(body.tool, body.parameter, body.result);
    case "Message":
      return reporter.response(body.text);
    // For the event log.
    case "McpCall":
      return Effect.void;
    case "Warning":
    case "RateLimited":
      return reporter.thought(body.text);
    case "Link":
      return reporter.addLink({ label: body.label, url: body.url });
    case "AuthRequired":
      return reporter.requestAuth({
        url: body.url,
        providerName: body.providerName,
        body: body.text,
        ...(body.userId === undefined ? {} : { userId: body.userId }),
      });
    case "TurnCompleted":
      return body.isError ? reporter.error(body.text) : reporter.response(body.text);
    case "Failed":
      return reporter.error(body.handoff.error?.message ?? summaryOf(body.handoff.summary, "The session failed."));
    case "Stopped":
      return reporter.response(summaryOf(body.handoff.summary, "Stopped."));
    // The last TurnCompleted already carried the answer.
    case "Completed":
      return Effect.void;
  }
};
