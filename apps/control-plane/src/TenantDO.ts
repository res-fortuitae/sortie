/**
 * One Durable Object per tenant (workspace), named `tenantKey(source, id)`.
 *
 * Holds every credential of the tenant, sealed at rest (`Tenant.ts`). The
 * owner's object (`OWNER`) additionally backs the deployment-wide stores
 * (`OwnerStores.ts`) through `kv*`.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { kvOver } from "./Kv.ts";
import { OBJECT_ERRORS, type ObjectError, type TenantRpc } from "./Rpc.ts";
import { EncryptionKeyConfig } from "./Settings.ts";
import { makeTenant } from "./Tenant.ts";

export class TenantDO extends Cloudflare.DurableObject<TenantDO, TenantRpc<ObjectError>>()("TenantDO", {
  errors: OBJECT_ERRORS,
}) {}

export const layerTenantDO = TenantDO.make(
  Effect.gen(function* () {
    const encryptionKey = yield* EncryptionKeyConfig;
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.succeed(makeTenant(kvOver(state.storage), encryptionKey));
  }).pipe(
    // The entry point of the object: an unusable deployment does not start.
    Effect.orDie,
  ),
);
