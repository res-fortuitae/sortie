/** The services of one accepted session, beside its control channel. */
import * as Layer from "effect/Layer";
import { layerCheckpointer } from "./Checkpointer.ts";
import { layerPublisher } from "./Publisher.ts";
import { layerRescueUploader } from "./Rescue.ts";
import { layerWorkspace } from "./Workspace.ts";

export const layerSession = layerCheckpointer.pipe(
  Layer.provideMerge(layerPublisher),
  Layer.provideMerge(Layer.mergeAll(layerWorkspace, layerRescueUploader)),
);
