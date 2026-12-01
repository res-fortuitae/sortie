/**
 * EXAMPLE (not registered by default): an environment layered on a Boat
 * snapshot saved elsewhere. That snapshot already contains the monorepo
 * checked out at `/home/user/workspace/monorepo` with warm dependency
 * caches, so a session only fetches + resets to `origin/<baseBranch>` and
 * runs `bun install --frozen-lockfile` (fast against the baked cache).
 *
 * Replace `MONOREPO_BASE_SNAPSHOT` with the name of your saved snapshot
 * (`boat snapshot save`, `POST /saved-snapshots`, or another `Boat.Snapshot`)
 * or a `bsh_…` share code. The agent tooling and the runner are layered on
 * top of it.
 */
import { agentSnapshot } from "../snapshot.ts";

export const MONOREPO_BASE_SNAPSHOT = "acme-monorepo-base";

export const MonorepoSnapshot = agentSnapshot("Monorepo", {
  type: "default",
  from: { name: MONOREPO_BASE_SNAPSHOT },
});
