/**
 * The MicroVM image Layers of every registered environment — provide this on
 * the alchemy stack (like `Effect.provide(ShellImageLive)` in the alchemy
 * cloudflare-microvm-shell example) so each image is built and its class
 * resolves wherever it is bound (`AWS.Lambda.RunMicrovm(SampleAgentVm)`).
 *
 * Separate from `index.ts` on purpose: importing an image module pulls in the
 * in-VM runner program, which must never end up in the Worker bundle.
 */
import * as Layer from "effect/Layer";
import DocsImageLive from "./docs/image.ts";
import SampleImageLive from "./sample/image.ts";

export { default as SampleImageLive } from "./sample/image.ts";
export { default as DocsImageLive } from "./docs/image.ts";
/** Not part of `EnvironmentImagesLive` — example only. */
export { default as MonorepoImageLive } from "./monorepo-snapshot/image.ts";

export const EnvironmentImagesLive = Layer.mergeAll(
  SampleImageLive,
  DocsImageLive,
  // MonorepoImageLive — add together with monorepoSnapshotEnvironment.
);
