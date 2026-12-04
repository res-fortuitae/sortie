/**
 * The environment registry. An agent names the one it works in.
 *
 * This entry is safe to import from the control plane (Worker/DOs): it only
 * declares each environment's Boat snapshots. The runner bundle those
 * snapshots carry is built at plan time by `RunnerBundleLive`
 * (`@sortie/environments/runner-bundle`) — provide it on the alchemy stack,
 * never in the Worker.
 */
import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { docsEnvironment } from "./docs/environment.ts";
import { sampleEnvironment } from "./sample/environment.ts";

export type { EnvironmentSpec } from "@sortie/runner/Environment";
export { sampleEnvironment } from "./sample/environment.ts";
export { SampleSnapshot } from "./sample/snapshot.ts";
export { DOCS_SETUP_MARKER, docsEnvironment } from "./docs/environment.ts";
export { DocsSnapshot } from "./docs/snapshot.ts";
/**
 * Example of a snapshot-based environment. Exported for reference but
 * deliberately NOT in `environments` (its base snapshot name is a placeholder).
 */
export { monorepoSnapshotEnvironment } from "./monorepo-snapshot/environment.ts";
export { MonorepoSnapshot } from "./monorepo-snapshot/snapshot.ts";
export { agentSnapshot, RunnerBundle } from "./snapshot.ts";
export type { AgentSnapshotOptions } from "./snapshot.ts";

export const environments: ReadonlyArray<EnvironmentSpec> = [
  sampleEnvironment,
  docsEnvironment,
  // monorepoSnapshotEnvironment — example only, see ./monorepo-snapshot
];
