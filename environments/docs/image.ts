/**
 * The docs environment's MicroVM image: declaration + in-VM program (the
 * bundle entry, like `../sample/image.ts`). Its Layer is provided on the
 * stack through `../images.ts`.
 */
import * as AWS from "@alchemy.run/aws";
import { agentImageProps, ensureSubreaper, makeRunnerProgram } from "@sortie/runner";
import * as Effect from "effect/Effect";
import { DocsAgentVm } from "./vm.ts";

export { DocsAgentVm };

// In the VM (PID 1) this re-execs the program under tini (see sample/image.ts).
await ensureSubreaper();

export const DocsBuildRole = AWS.IAM.Role("DocsAgentVmBuildRole");

/** Node-only base (no Bun): the runner helper appends git, Node 24, tini and the SDK. */
export const DOCS_DOCKERFILE = `
FROM public.ecr.aws/lambda/microvms:al2023-minimal
RUN dnf install -y tar gzip findutils which procps-ng && dnf clean all
RUN mkdir -p /workspace
`.trim();

export default DocsAgentVm.make(
  DocsBuildRole.pipe(
    Effect.map((buildRole) =>
      agentImageProps({
        main: import.meta.filename,
        buildRole,
        memoryMiB: 1024,
        dockerfile: DOCS_DOCKERFILE,
        description: "sortie docs agent environment (acme/docs)",
      }),
    ),
  ),
  makeRunnerProgram(),
);
