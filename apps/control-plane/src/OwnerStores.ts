/**
 * Deployment-wide state. Sortie has one owner, so it lives in one Durable
 * Object: the Claude token and MCP secrets (sealed), cooldowns, slots, the
 * sandbox ledger, what has been accepted before and what is on its way.
 */
import {
  CredentialCooldowns,
  CredentialVault,
  DurableStore,
  Ids,
  IdempotencyStore,
  Limits,
  makeCredentialCooldowns,
  makeCredentialVault,
  makeIdempotencyStore,
  makeSandboxLedger,
  makeSessionSlots,
  SandboxLedger,
  SessionSlots,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { BootstrapCredentials, EncryptionKey } from "./Config.ts";
import { EventSpool, makeEventSpool } from "./EventSpool.ts";
import { storeOver } from "./Kv.ts";
import { LlmUsage, makeLlmUsage } from "./LlmUsage.ts";
import { makePendingStarts, PendingStarts } from "./PendingStarts.ts";
import { Tenants } from "./Rpc.ts";

/** The Durable Object every part of the deployment shares. */
export const OWNER = { source: "sortie", tenantId: "owner" } as const;

/** Its storage. */
export class OwnerStore extends Context.Service<OwnerStore, DurableStore.DurableStore>()(
  "@sortie/control-plane/OwnerStore",
) {}

export const layerOwnerStore: Layer.Layer<OwnerStore, never, Tenants> = Layer.effect(
  OwnerStore,
  Effect.map(Tenants, (tenants) => storeOver(tenants.get(OWNER.source, OWNER.tenantId))),
);

export type OwnerStores =
  | CredentialCooldowns
  | CredentialVault
  | EventSpool
  | IdempotencyStore
  | LlmUsage
  | PendingStarts
  | SandboxLedger
  | SessionSlots;

const layerVault = Layer.effect(
  CredentialVault,
  Effect.gen(function* () {
    const { key: encryptionKey } = yield* EncryptionKey;
    const { claudeToken, mcpSecrets } = yield* BootstrapCredentials;
    return makeCredentialVault(yield* OwnerStore, {
      encryptionKey,
      bootstrapClaudeToken: claudeToken,
      bootstrapMcpSecrets: mcpSecrets,
    });
  }),
);

const layerSpool = Layer.effect(
  EventSpool,
  Effect.gen(function* () {
    return makeEventSpool(yield* OwnerStore, yield* Ids);
  }),
);

export const layerOwnerStores: Layer.Layer<
  OwnerStores,
  never,
  BootstrapCredentials | EncryptionKey | Ids | OwnerStore
> = Layer.mergeAll(
  layerVault,
  layerSpool,
  Layer.effect(CredentialCooldowns, Effect.map(OwnerStore, makeCredentialCooldowns)),
  Layer.effect(IdempotencyStore, Effect.map(OwnerStore, makeIdempotencyStore)),
  Layer.effect(PendingStarts, Effect.map(OwnerStore, makePendingStarts)),
  Layer.effect(LlmUsage, Effect.map(OwnerStore, makeLlmUsage)),
  Layer.effect(SandboxLedger, Effect.map(OwnerStore, makeSandboxLedger)),
  Layer.effect(
    SessionSlots,
    Effect.map(OwnerStore, (store) => makeSessionSlots(store, Limits.maxConcurrentSessionsPerTenant)),
  ),
);
