/**
 * CONTRACT — an environment is one container/monorepo the agent can work in.
 * Each environment owns a MicroVM image (built from a Dockerfile or layered
 * on an existing MicroVM snapshot via `baseImage`) plus routing rules.
 */
import type * as AWS from "@alchemy.run/aws";
import type { RepoRef } from "@sortie/core";
import type * as Effect from "effect/Effect";

/**
 * What `AWS.Lambda.RunMicrovm(image)` (and the other per-image bindings)
 * accept: the image CLASS declared with
 * `class X extends AWS.Lambda.MicrovmImage<X>()("X") {}`. The class itself is
 * an `Effect` yielding the `MicrovmImage` resource (requiring the AWS
 * providers), which the binding resolves — see `BindParameters` in
 * `alchemy/Binding`. Each image's `.make(...)` Layer must be provided on the
 * stack (`EnvironmentImagesLive`).
 */
export type EnvironmentImage = Effect.Effect<
  AWS.Lambda.MicrovmImage,
  never,
  AWS.Lambda.MicrovmImage["Providers"]
> & {
  readonly LogicalId: string;
};

export interface EnvironmentLimits {
  readonly maxSessionSeconds?: number;
  readonly idleSeconds?: number;
  readonly maxBudgetUsd?: number;
  readonly maxTurns?: number;
}

export interface EnvironmentMatch {
  /** Source-app team keys, e.g. Linear `ENG`. */
  readonly teams?: ReadonlyArray<string>;
  /** Labels; `env:<id>` always matches regardless of this list. */
  readonly labels?: ReadonlyArray<string>;
  /** `owner/name` repository hints. */
  readonly repositories?: ReadonlyArray<string>;
}

export interface EnvironmentSpec {
  readonly id: string;
  readonly description: string;
  /** The MicroVM image class (declared with `AWS.Lambda.MicrovmImage<Self>()(…)`). */
  readonly image: EnvironmentImage;
  readonly repo: RepoRef;
  /** Path inside the VM where the repo lives (pre-baked or cloned on start). */
  readonly workdir: string;
  readonly setupCommands: ReadonlyArray<string>;
  readonly match: EnvironmentMatch;
  readonly limits: EnvironmentLimits;
  readonly model?: string;
}
