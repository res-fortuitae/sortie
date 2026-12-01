/**
 * The whole system as one Alchemy stack. `bun run dev` runs the Worker +
 * Durable Objects locally in workerd; session sandboxes run on Boat
 * (boat.dev), so the stack needs Boat credentials (`BOAT_API_KEY`, or
 * `alchemy profile edit --reconfigure Boat`) and a public `VM_PUBLIC_URL`
 * tunnelled to the local Worker.
 *
 *   Linear ─webhook─▶ ControlPlane Worker ─Queue─▶ SessionDO ─CreateSandbox─▶ Boat sandbox (runner)
 *
 * See docs/ARCHITECTURE.md.
 */
import * as Boat from "@alchemy.run/boat";
import * as Cloudflare from "@alchemy.run/cloudflare";
import ControlPlane from "@sortie/control-plane/Worker";
import { environments } from "@sortie/environments";
import { RunnerBundleLive } from "@sortie/environments/runner-bundle";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export default Alchemy.Stack(
  "Sortie",
  {
    providers: Layer.mergeAll(Boat.providers(), Cloudflare.providers()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    // Declare every environment's snapshots first, with the runner bundle in
    // scope; the Worker's bindings then reference the same resources.
    for (const env of environments) yield* env.snapshot;
    const worker = yield* ControlPlane;
    return { url: worker.url.as<string>() };
  }).pipe(Effect.provide(RunnerBundleLive)),
);
