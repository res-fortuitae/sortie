/**
 * CONTRACT — an environment is one container/monorepo the agent can work in.
 * Each environment owns a Boat snapshot (its tooling plus the runner, see
 * `Sandbox.ts`) that every session sandbox starts from.
 */
import type * as Boat from "@alchemy.run/boat";
import type { RepoRef } from "@sortie/core";
import type * as Effect from "effect/Effect";
import type { SandboxType } from "./Sandbox.ts";

/**
 * What `Boat.CreateSandbox(...)` starts session sandboxes from: the
 * environment's `Boat.Snapshot` declaration (an Effect yielding the resource;
 * resource registration is idempotent, so the stack and every binding site
 * may yield it).
 */
export type EnvironmentSnapshot = Effect.Effect<Boat.Snapshot, never, Boat.Providers>;

export interface EnvironmentLimits {
  readonly maxSessionSeconds?: number;
  readonly maxBudgetUsd?: number;
  readonly maxTurns?: number;
}

export interface EnvironmentSpec {
  readonly id: string;
  readonly description: string;
  /** The snapshot session sandboxes start from (tooling + runner). */
  readonly snapshot: EnvironmentSnapshot;
  /** Boat machine size for this environment's sandboxes. */
  readonly sandboxType: SandboxType;
  readonly repo: RepoRef;
  /** Path inside the sandbox where the repo lives (pre-baked or cloned on start). */
  readonly workdir: string;
  readonly setupCommands: ReadonlyArray<string>;
  /** Empty: no environment limits its sessions. */
  readonly limits: EnvironmentLimits;
}
