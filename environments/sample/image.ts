/**
 * The sample environment's MicroVM image: declaration + in-VM program.
 *
 * This file is the image's bundle entry (`main: import.meta.filename`) — the
 * bundled program is its DEFAULT export, the `.make()` Layer, which must
 * also be provided on the stack (see `../images.ts`).
 */
import * as AWS from "@alchemy.run/aws";
import { agentImageProps, ensureSubreaper, makeRunnerProgram } from "@sortie/runner";
import * as Effect from "effect/Effect";
import { SampleAgentVm } from "./vm.ts";

export { SampleAgentVm };

// In the VM (PID 1) this re-execs the program under tini and never resolves,
// which also holds back alchemy's bootstrap from serving in PID 1. Elsewhere
// (the deploy host, tests) it resolves at once.
await ensureSubreaper();

/** Bare build role; the image grants it trust + build permissions. */
export const SampleBuildRole = AWS.IAM.Role("SampleAgentVmBuildRole");

/** Base layer: Bun (+ the Node 24 / git / SDK tooling the runner helper appends). */
export const SAMPLE_DOCKERFILE = `
FROM public.ecr.aws/lambda/microvms:al2023-minimal
RUN dnf install -y unzip tar gzip findutils which procps-ng diffutils make gcc-c++ && dnf clean all
RUN curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash && bun --version
RUN mkdir -p /workspace
`.trim();

export default SampleAgentVm.make(
  SampleBuildRole.pipe(
    Effect.map((buildRole) =>
      agentImageProps({
        main: import.meta.filename,
        buildRole,
        memoryMiB: 2048,
        dockerfile: SAMPLE_DOCKERFILE,
        description: "sortie sample agent environment (acme/sample)",
      }),
    ),
  ),
  makeRunnerProgram(),
);
