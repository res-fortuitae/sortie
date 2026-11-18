/**
 * The integration seam. Linear is one implementation; Slack, GitHub Issues,
 * Jira… are added by writing another `Integration` and listing its Layer in
 * `src/worker/Integrations.ts`. Nothing in the session engine imports an
 * integration directly.
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type { InboundEvent, SessionRef, SessionStarted } from "./Domain.ts";

/** A webhook as received at the edge, already buffered. */
export interface InboundRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: string;
}

export class InvalidWebhook extends Data.TaggedError("InvalidWebhook")<{
  readonly reason: string;
}> {}

export class IntegrationError extends Data.TaggedError("IntegrationError")<{
  readonly integration: string;
  readonly message: string;
}> {}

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
  /** Verify + decode a webhook. Unknown/irrelevant events decode to `[]`. */
  readonly decode: (request: InboundRequest) => Effect.Effect<ReadonlyArray<InboundEvent>, InvalidWebhook>;
  /**
   * Called at the edge before the event is queued, so slow app deadlines
   * (Linear: first activity within 10s) are met before any VM boots.
   */
  readonly acknowledge: (event: SessionStarted) => Effect.Effect<void, IntegrationError>;
  /**
   * Optional, best-effort enrichment run in the queue consumer (off the
   * webhook's response deadline), e.g. fetching labels for routing. Never fails.
   */
  readonly enrich?: (event: SessionStarted) => Effect.Effect<SessionStarted>;
  readonly reporter: (context: ReporterContext) => Reporter;
  /** Optional app install flow (OAuth) mounted at `/integrations/<id>/…`. */
  readonly install?: InstallFlow;
}

/** An OAuth2 token grant as stored by the control plane (times in epoch ms). */
export interface OAuthGrant {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly refreshTokenExpiresAt?: number;
  readonly scope?: string;
}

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
