/**
 * The environment registry and router.
 *
 * This entry is safe to import from the control plane (Worker/DOs): it only
 * references image CLASSES. The image Layers (which carry the in-VM runner
 * program) live in `@sortie/environments/images` — provide
 * `EnvironmentImagesLive` on the alchemy stack, not in the Worker.
 */
import type { RoutingHints } from "@sortie/core";
import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { makeRouter } from "./router.ts";
import { docsEnvironment } from "./docs/environment.ts";
import { sampleEnvironment } from "./sample/environment.ts";

export type { EnvironmentSpec } from "@sortie/runner/Environment";
export { makeRouter, normalizeRepository } from "./router.ts";
export { sampleEnvironment } from "./sample/environment.ts";
export { SampleAgentVm } from "./sample/vm.ts";
export { DOCS_SETUP_MARKER, docsEnvironment } from "./docs/environment.ts";
export { DocsAgentVm } from "./docs/vm.ts";
/**
 * Example of a snapshot-based environment. Exported for reference but
 * deliberately NOT in `environments` (its `baseImage` ARN is a placeholder).
 */
export { monorepoSnapshotEnvironment } from "./monorepo-snapshot/environment.ts";
export { MonorepoAgentVm } from "./monorepo-snapshot/vm.ts";

export const environments: ReadonlyArray<EnvironmentSpec> = [
  sampleEnvironment,
  docsEnvironment,
  // monorepoSnapshotEnvironment — example only, see ./monorepo-snapshot
];

export const defaultEnvironmentId = "sample";

export const getEnvironment = (id: string): EnvironmentSpec | undefined =>
  environments.find((env) => env.id === id);

export const routeEnvironment: (hints: RoutingHints) => EnvironmentSpec = makeRouter(
  environments,
  defaultEnvironmentId,
);
