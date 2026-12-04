/** What the HTTP API needs of the session engine; the control plane implements it over its RPC. */
import type {
  AgentNotFound,
  ConcurrencyLimit,
  MessageAccepted,
  RepositoryNotAllowed,
  SessionClosed,
  SessionNotFound,
  SessionStatus,
  SessionView,
  Unavailable,
} from "@sortie/client";
import type { AgentName, SessionEvent, SessionKey, SessionMcpCredential, SessionStarted } from "@sortie/core";
import type { Requester } from "@sortie/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface GatewayCreate {
  readonly sessionKey: SessionKey;
  readonly agent: AgentName;
  /** Carries no secrets: per-session MCP credentials are already in the vault. */
  readonly event: SessionStarted;
}

export interface GatewayMessage {
  readonly sessionKey: SessionKey;
  readonly sessionId: string;
  readonly author: Requester;
  readonly text: string;
  readonly messageId: string;
  /** Fresh per-session MCP credentials, kept by the session until it ends. */
  readonly credentials: Readonly<Record<string, SessionMcpCredential>>;
}

export interface GatewaySession {
  readonly sessionKey: SessionKey;
  readonly sessionId: string;
}

export interface GatewayEvents extends GatewaySession {
  readonly after: number;
  readonly limit: number;
}

export interface GatewayEventPage {
  readonly events: ReadonlyArray<SessionEvent>;
  readonly firstSeq: number;
  readonly lastSeq: number;
}

export class SessionGateway extends Context.Service<
  SessionGateway,
  {
    /** Idempotent by `sessionKey`: an existing session answers its status and nothing starts. */
    readonly create: (
      request: GatewayCreate,
    ) => Effect.Effect<SessionStatus, AgentNotFound | RepositoryNotAllowed | ConcurrencyLimit | Unavailable>;
    /** Idempotent by `messageId`. */
    readonly message: (
      request: GatewayMessage,
    ) => Effect.Effect<MessageAccepted, SessionNotFound | SessionClosed | ConcurrencyLimit | Unavailable>;
    /** Idempotent; the state after the request was taken. */
    readonly stop: (request: GatewaySession) => Effect.Effect<SessionView, SessionNotFound | Unavailable>;
    readonly status: (request: GatewaySession) => Effect.Effect<SessionView, SessionNotFound | Unavailable>;
    /** Events with `seq > after`, oldest first. */
    readonly events: (request: GatewayEvents) => Effect.Effect<GatewayEventPage, SessionNotFound | Unavailable>;
  }
>()("@sortie/integration-http/SessionGateway") {}
