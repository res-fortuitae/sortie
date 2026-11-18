/**
 * EXAMPLE (not registered by default): an environment layered on an existing
 * MicroVM snapshot via `baseImage`. The snapshot already contains the
 * monorepo checked out at `/workspace/monorepo` with warm dependency caches,
 * so a session only fetches + resets to `origin/<baseBranch>` and runs
 * `bun install --frozen-lockfile` (fast against the baked cache).
 *
 * Replace `MONOREPO_BASE_IMAGE_ARN` with the ARN of your snapshot image
 * (e.g. one built by another `AWS.Lambda.MicrovmImage`, which can also be
 * passed directly as `baseImage`).
 *
 * NOTE (alchemy dev / Floci): the local provider builds images with a plain
 * host `docker build` of the Dockerfile, so the snapshot's contents are not
 * present locally — the runner then simply clones the repo into the workdir.
 */
import * as AWS from "@alchemy.run/aws";
import { agentImageProps, ensureSubreaper, makeRunnerProgram } from "@sortie/runner";
import * as Effect from "effect/Effect";
import { MonorepoAgentVm } from "./vm.ts";

export { MonorepoAgentVm };

// In the VM (PID 1) this re-execs the program under tini and never resolves,
// which also holds back alchemy's bootstrap from serving in PID 1. Elsewhere
// (the deploy host, tests) it resolves at once.
await ensureSubreaper();

export const MONOREPO_BASE_IMAGE_ARN = "arn:aws:lambda:us-east-1:123456789012:microvm-image:acme-monorepo-base";

export const MonorepoBuildRole = AWS.IAM.Role("MonorepoAgentVmBuildRole");

export default MonorepoAgentVm.make(
  MonorepoBuildRole.pipe(
    Effect.map((buildRole) =>
      agentImageProps({
        main: import.meta.filename,
        buildRole,
        baseImage: MONOREPO_BASE_IMAGE_ARN,
        memoryMiB: 8192,
        description: "sortie monorepo agent environment (snapshot-based)",
      }),
    ),
  ),
  makeRunnerProgram(),
);
