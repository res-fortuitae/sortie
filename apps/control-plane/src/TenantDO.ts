/**
 * One Durable Object per tenant (workspace), named `tenantKey(source, id)`.
 *
 * Holds every credential of the tenant, sealed at rest (`Tenant.ts`). The
 * owner's object (`OWNER`) additionally backs the deployment-wide stores
 * (`OwnerStores.ts`) through `kv*`.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import { loadSettings } from "@sortie/core";
import * as Effect from "effect/Effect";
import { kvOver } from "./Kv.ts";
import { makeTenant } from "./Tenant.ts";

export default class TenantDO extends Cloudflare.DurableObject<TenantDO>()(
  "TenantDO",
  Effect.gen(function* () {
    const settings = yield* loadSettings;
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.succeed({ ...makeTenant(kvOver(state.storage), settings.encryptionKey) });
  }),
) {}
