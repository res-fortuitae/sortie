/**
 * Declares an environment's Boat snapshots: the snapshot every session
 * sandbox of that environment starts from.
 *
 * Two layers, so that editing the runner never re-runs the slow setup:
 *
 * 1. `<Id>Tooling` — `agentToolingCommands()` (git, tini, Node, Claude Agent
 *    SDK) plus the environment's own setup (`setup`), on a fresh sandbox or
 *    on `from` (a snapshot saved elsewhere, e.g. a pre-cloned monorepo);
 * 2. `<Id>Runner` — `<Id>Tooling` plus the bundled runner program.
 *
 * Worker-safe: this module only declares resources. The runner bundle is
 * built at plan time by `RunnerBundleLive` (`./runner-bundle.ts`), which the
 * stack provides; inside the deployed Worker the snapshots are only read for
 * their name, so the bundle is never needed (or shipped) there.
 */
import * as Boat from "@alchemy.run/boat";
import type {} from "alchemy/Phase";
import { agentToolingCommands, type SandboxType } from "@sortie/runner/Sandbox";
import type { EnvironmentSnapshot } from "@sortie/runner/Environment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** The commands that write the bundled runner into a sandbox (see `./runner-bundle.ts`). */
export class RunnerBundle extends Context.Service<RunnerBundle, { readonly commands: ReadonlyArray<string> }>()(
  "sortie/RunnerBundle",
) {}

/** Folded to `true` by Alchemy's bundler, which matches exactly this expression: no cast, no alias. */
const atRuntime = () => globalThis.__ALCHEMY_RUNTIME__ === true;

/**
 * The runner layer's setup commands. At plan time they come from
 * `RunnerBundleLive`; inside a deployed host (where a snapshot's props are
 * never planned) there are none.
 */
const runnerCommands: Effect.Effect<string[]> = Effect.serviceOption(RunnerBundle).pipe(
  Effect.flatMap(
    Option.match({
      onSome: (bundle) => Effect.succeed([...bundle.commands]),
      onNone: () =>
        atRuntime()
          ? Effect.succeed([])
          : Effect.die(
              new Error("RunnerBundle is not provided: provide RunnerBundleLive (@sortie/environments/runner-bundle) on the stack"),
            ),
    }),
  ),
);

export interface AgentSnapshotOptions {
  /** Environment-specific setup run after the agent tooling (cwd `/home/user`). */
  readonly setup?: ReadonlyArray<string>;
  /** Machine size the snapshot is built on. @default "default" */
  readonly type?: SandboxType;
  /**
   * Start from a snapshot saved elsewhere (`{ name }`, or a `bsh_…` share
   * code as the name) instead of a fresh sandbox.
   */
  readonly from?: Boat.SnapshotBase;
  /** Build in a dedicated environment with every credential source disabled;
   * descendants may then opt into Boat-managed authentication. */
  readonly buildEnvironment?: string;
}

/** The runner snapshot of environment `id` (see the module docs). */
export const agentSnapshot = (id: string, options: AgentSnapshotOptions = {}): EnvironmentSnapshot => {
  const type = options.type ?? "default";
  // This environment has every credential source disabled. Keeping noEnv off
  // allows runtime descendants to opt into Boat's managed Claude login.
  // noEnv:true permanently disables injection for the entire snapshot lineage.
  const build = options.buildEnvironment === undefined
    ? {}
    : { noEnv: false, environment: options.buildEnvironment };
  const tooling = Boat.Snapshot(`${id}Tooling`, {
    ...build,
    run: [...agentToolingCommands(), ...(options.setup ?? [])],
    type,
    ...(options.from !== undefined ? { from: options.from } : {}),
  });
  return Boat.Snapshot(`${id}Runner`, { ...build, from: tooling, type, run: runnerCommands });
};
