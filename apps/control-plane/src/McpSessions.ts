/** The MCP proxy's view of sessions: who may call what, and where calls are recorded. */
import { CredentialVault, McpServerName, McpServerRegistry, type SessionKey, type SessionMcpCredential, TenantTokens } from "@sortie/core";
import {
  McpAudit,
  McpAuthorizerUnavailable,
  type McpGrant,
  McpSessionAuthorizer,
  McpSessionRefused,
} from "@sortie/mcp-proxy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { Sessions } from "./Rpc.ts";

const unavailable = () => new McpAuthorizerUnavailable();

/** A live session's bearer opens the servers of the agent it was started as. */
export const layerMcpAuthorizer: Layer.Layer<
  McpSessionAuthorizer,
  never,
  CredentialVault | McpServerRegistry | Sessions | TenantTokens
> =
  Layer.effect(
    McpSessionAuthorizer,
    Effect.gen(function* () {
      const sessions = yield* Sessions;
      const vault = yield* CredentialVault;
      const registry = yield* McpServerRegistry;
      const tokens = yield* TenantTokens;
      const perSession: ReadonlySet<string> = new Set(
        registry.list.filter(({ auth }) => auth._tag === "Session").map(({ name }) => name),
      );

      const credential = (key: SessionKey, server: McpServerName) =>
        vault.sessionMcp(key, server).pipe(
          Effect.map((value): ReadonlyArray<readonly [McpServerName, SessionMcpCredential]> => [[server, value]]),
          Effect.catchTags({
            MissingCredential: () => Effect.succeed([]),
            CredentialUnreadable: () => Effect.fail(unavailable()),
            StoreError: () => Effect.fail(unavailable()),
          }),
        );

      return McpSessionAuthorizer.of({
        authorize: (key, bearer) =>
          Effect.gen(function* () {
            const grant = yield* sessions
              .get(key)
              .authorize(Redacted.value(bearer))
              .pipe(Effect.mapError(unavailable));
            if (grant === null) return yield* new McpSessionRefused();
            const own = Object.keys(grant.mcp).filter((name) => perSession.has(name)).map((name) => McpServerName.make(name));
            const credentials = yield* Effect.forEach(own, (server) => credential(key, server), { concurrency: "unbounded" });
            const installs = registry.list.filter((spec) => spec.auth._tag === "Install" && Object.hasOwn(grant.mcp, spec.name));
            const installed = yield* Effect.forEach(installs, (spec) => {
              if (spec.auth._tag !== "Install") return Effect.succeed([]);
              return tokens.accessToken(spec.auth.source, spec.auth.tenantId).pipe(
                Effect.map((token): ReadonlyArray<readonly [McpServerName, SessionMcpCredential]> => [[spec.name, { bearer: Redacted.make(token) }]]),
                Effect.catch(() => Effect.succeed([])),
              );
            });
            return {
              servers: grant.mcp,
              depth: grant.depth,
              credentials: Object.fromEntries([...credentials.flat(), ...installed.flat()]),
            } satisfies McpGrant;
          }),
      });
    }),
  );

/** Into the session's own event log. */
export const layerMcpAudit: Layer.Layer<McpAudit, never, Sessions> = Layer.effect(
  McpAudit,
  Effect.map(Sessions, (sessions) => ({
    record: (key, entries) =>
      sessions
        .get(key)
        .audit(entries)
        .pipe(
          Effect.catch((error) =>
            Effect.logError(
              `mcp audit of ${key} failed: ${entries.map((e) => `${e.server}/${e.tool} ${e.decision}`).join(", ")}`,
              error,
            ),
          ),
        ),
  })),
);
