/** The services of one accepted session. */
import type { StartRequest } from "@sortie/core";
import * as Layer from "effect/Layer";
import { layerCheckpointer } from "./Checkpointer.ts";
import { layerControl } from "./Control.ts";
import { layerPublisher } from "./Publisher.ts";
import { layerRescueUploader } from "./Rescue.ts";
import { StartedSession } from "./StartedSession.ts";
import { layerWorkspace } from "./Workspace.ts";

export const layerSession = (request: StartRequest) =>
  layerCheckpointer.pipe(
    Layer.provideMerge(layerPublisher),
    Layer.provideMerge(Layer.mergeAll(layerControl, layerWorkspace, layerRescueUploader)),
    Layer.provideMerge(Layer.succeed(StartedSession, request)),
  );
