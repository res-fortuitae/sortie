/** Bundled by `worker-bundle.test.ts` the way Alchemy bundles a Worker. */
import { AgentRegistry } from "@sortie/core";
import * as Effect from "effect/Effect";
import { layerAgents } from "../index.ts";

export default {
  fetch: async (): Promise<Response> =>
    Response.json(
      await Effect.runPromise(
        AgentRegistry.pipe(
          Effect.flatMap((registry) => Effect.forEach(registry.list, (agent) => registry.get(agent.name))),
          Effect.provide(layerAgents),
        ),
      ),
    ),
};
