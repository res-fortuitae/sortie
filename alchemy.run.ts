/**
 * The whole system as one Alchemy stack. Local only: `bun run dev` runs the
 * Worker + Durable Objects in workerd and the MicroVM images/instances on the
 * Floci emulator (Docker). Nothing is ever deployed.
 *
 *   Linear ─webhook─▶ ControlPlane Worker ─Queue─▶ SessionDO ─RunMicrovm─▶ runner VM
 *
 * See docs/ARCHITECTURE.md.
 */
import * as AWS from "@alchemy.run/aws";
import * as Cloudflare from "@alchemy.run/cloudflare";
import ControlPlane from "@lca/control-plane/Worker";
import { EnvironmentImagesLive } from "@lca/environments/images";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export default Alchemy.Stack(
  "LinearCodingAgent",
  {
    providers: Layer.mergeAll(AWS.providers(), Cloudflare.providers()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const worker = yield* ControlPlane;
    return { url: worker.url.as<string>() };
  }).pipe(Effect.provide(EnvironmentImagesLive)),
);
