/**
 * CONTRACT — an environment is one container/monorepo the agent can work in.
 * Each environment owns a MicroVM image (built from a Dockerfile or layered
 * on an existing MicroVM snapshot via `baseImage`) plus routing rules.
 */
import type * as AWS from "@alchemy.run/aws";
import type { RepoRef } from "@lca/core";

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
  readonly image: AWS.Lambda.MicrovmImage;
  readonly repo: RepoRef;
  /** Path inside the VM where the repo lives (pre-baked or cloned on start). */
  readonly workdir: string;
  readonly setupCommands: ReadonlyArray<string>;
  readonly match: EnvironmentMatch;
  readonly limits: EnvironmentLimits;
  readonly model?: string;
}
