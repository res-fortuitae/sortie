/** Image class for the monorepo-snapshot example (handle only — see `image.ts`). */
import * as AWS from "@alchemy.run/aws";

export class MonorepoAgentVm extends AWS.Lambda.MicrovmImage<MonorepoAgentVm>()("MonorepoAgentVm") {}
