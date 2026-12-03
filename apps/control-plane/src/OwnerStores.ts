/**
 * Deployment-wide state. Sortie has one owner, so it lives in one Durable
 * Object: the Claude token and MCP secrets (sealed), cooldowns, slots, the
 * sandbox ledger, and what has been accepted before.
 */
import {
  CredentialCooldowns,
  CredentialVault,
  IdempotencyStore,
  Limits,
  makeCredentialCooldowns,
  makeCredentialVault,
  makeIdempotencyStore,
  SandboxLedger,
  SessionSlots,
  type DurableStore,
  type Settings,
} from "@sortie/core";
import { makePendingStarts, PendingStarts } from "./PendingStarts.ts";
import { makeSandboxLedger, makeSessionSlots } from "@sortie/session";
import * as Layer from "effect/Layer";
import { storeOver } from "./Kv.ts";
import type { TenantLookup } from "./Tokens.ts";

/** The Durable Object every part of the deployment shares. */
export const OWNER = { source: "sortie", tenantId: "owner" } as const;

export const ownerStore = (tenants: TenantLookup): DurableStore.DurableStore =>
  storeOver(tenants(OWNER.source, OWNER.tenantId));

export type OwnerStores = CredentialVault | CredentialCooldowns | IdempotencyStore | SandboxLedger | SessionSlots | PendingStarts;

export const layerOwnerStores = (
  settings: Pick<Settings, "encryptionKey" | "claude" | "mcp">,
  store: DurableStore.DurableStore,
): Layer.Layer<OwnerStores> =>
  Layer.mergeAll(
    Layer.succeed(
      CredentialVault,
      makeCredentialVault(store, {
        encryptionKey: settings.encryptionKey,
        bootstrapClaudeToken: settings.claude.oauthToken,
        bootstrapMcpSecrets: settings.mcp.secrets,
      }),
    ),
    Layer.succeed(CredentialCooldowns, makeCredentialCooldowns(store)),
    Layer.succeed(IdempotencyStore, makeIdempotencyStore(store)),
    Layer.succeed(PendingStarts, makePendingStarts(store)),
    Layer.succeed(SandboxLedger, makeSandboxLedger(store)),
    Layer.succeed(SessionSlots, makeSessionSlots(store, Limits.maxConcurrentSessionsPerTenant)),
  );
