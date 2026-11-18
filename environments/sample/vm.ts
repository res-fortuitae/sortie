/**
 * The sample environment's MicroVM image CLASS — a typed handle only.
 *
 * Kept apart from `image.ts` (the `.make()` Layer + in-VM runner program) so
 * that control-plane code that needs the class for `AWS.Lambda.RunMicrovm`
 * never bundles the runner or the Claude Agent SDK.
 */
import * as AWS from "@alchemy.run/aws";

export class SampleAgentVm extends AWS.Lambda.MicrovmImage<SampleAgentVm>()("SampleAgentVm") {}
