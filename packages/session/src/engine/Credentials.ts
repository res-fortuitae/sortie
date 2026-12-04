/** The credentials a session runs with: the model's, and those its requester brought. */
import {
  type AgentBundle,
  CredentialVault,
  McpServerRegistry,
  type SessionErrorCode,
  type SessionKey,
  type SessionMcpCredential,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";
import type { SessionInput, SessionRecord } from "../Record.ts";
import { type Actor, ModelKeys } from "../services.ts";
import type { Op } from "./SessionCommit.ts";

/** Per-session MCP credentials by server name. */
export type SessionCredentials = Readonly<Record<string, SessionMcpCredential>>;

export type ModelCredential =
  | { readonly _tag: "Ready"; readonly oauth: Redacted.Redacted<string> | null; readonly expiresAt: number | null }
  | { readonly _tag: "Missing"; readonly code: SessionErrorCode; readonly message: string };

export const actorOf = (record: SessionRecord, input: SessionInput): Actor => ({
  source: record.source,
  tenantId: record.tenantId,
  externalSessionId: record.externalSessionId,
  requester: input.requester,
});

const missing = (code: SessionErrorCode, message: string) => Effect.succeed<ModelCredential>({ _tag: "Missing", code, message });

export class RunCredentials extends Context.Service<
  RunCredentials,
  {
    readonly model: (auth: AgentBundle["spec"]["auth"], actor: Actor) => Op<ModelCredential>;
    /** Those of the agent's MCP servers that can be used: not one whose credential nobody brought. */
    readonly mcpServers: (key: SessionKey, mcp: SessionRecord["mcp"]) => Op<ReadonlyArray<string>>;
    /** Store what a message brought, then take the message. Never overtaken by `discard`. */
    readonly bring: <A>(key: SessionKey, credentials: SessionCredentials, take: Op<A>) => Op<A>;
    /** Delete what the session was brought, as `f` sees fit. Never overtakes `bring`. */
    readonly discard: <A>(key: SessionKey, f: (remove: Op<void>) => Op<A>) => Op<A>;
  }
>()("@sortie/session/RunCredentials") {}

export const layerRunCredentials: Layer.Layer<RunCredentials, never, CredentialVault | ModelKeys | McpServerRegistry> =
  Layer.effect(
    RunCredentials,
    Effect.gen(function* () {
      const vault = yield* CredentialVault;
      const modelKeys = yield* ModelKeys;
      const servers = yield* McpServerRegistry;
      const lock = yield* Semaphore.make(1);

      const usable = (key: SessionKey, server: string): Op<boolean> =>
        servers.get(server).pipe(
          Effect.flatMap(({ auth }) =>
            auth._tag === "Session" ? Effect.as(vault.sessionMcp(key, server), true) : Effect.succeed(true),
          ),
          Effect.catchTags({
            // Named by an agent and known to nobody: the proxy says so.
            UnknownMcpServer: () => Effect.succeed(true),
            MissingCredential: () => Effect.succeed(false),
            CredentialUnreadable: () => Effect.succeed(false),
          }),
        );

      return RunCredentials.of({
        model: (auth, actor) =>
          auth === "boat"
            ? Effect.succeed<ModelCredential>({ _tag: "Ready", oauth: null, expiresAt: null })
            : auth === "api_key"
            ? Effect.map(modelKeys.available(actor), (available): ModelCredential =>
                available
                  ? { _tag: "Ready", oauth: null, expiresAt: null }
                  : { _tag: "Missing", code: "needs_credentials", message: "No Anthropic API key is configured." },
              )
            : vault.claudeToken.pipe(
                Effect.map((token): ModelCredential => ({ _tag: "Ready", oauth: token.token, expiresAt: token.expiresAt })),
                Effect.catchTags({
                  MissingCredential: () =>
                    missing("needs_credentials", "No Claude subscription token is stored. Add one on the admin page."),
                  CredentialUnreadable: () =>
                    missing(
                      "needs_credentials",
                      "The stored Claude token cannot be read (the encryption key changed). Add it again.",
                    ),
                  CredentialExpired: () =>
                    missing("claude_auth_expired", "The Claude subscription token expired. Add a new one on the admin page."),
                }),
              ),
        mcpServers: (key, mcp) => Effect.filter(Object.keys(mcp), (server) => usable(key, server)),
        bring: (key, credentials, take) =>
          lock.withPermits(1)(
            Effect.forEach(
              Object.entries(credentials),
              ([server, credential]) => vault.setSessionMcp(key, server, credential),
              { discard: true },
            ).pipe(Effect.andThen(take)),
          ),
        discard: (key, f) => lock.withPermits(1)(f(vault.removeSession(key))),
      });
    }),
  );
