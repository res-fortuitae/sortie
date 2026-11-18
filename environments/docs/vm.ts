/** The docs environment's MicroVM image CLASS (handle only — see `image.ts`). */
import * as AWS from "@alchemy.run/aws";

export class DocsAgentVm extends AWS.Lambda.MicrovmImage<DocsAgentVm>()("DocsAgentVm") {}
