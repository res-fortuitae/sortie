import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { MonorepoSnapshot } from "./snapshot.ts";

/**
 * EXAMPLE — not in the `environments` registry. To enable it, add it to
 * `environments` in `../index.ts` (and set `MONOREPO_BASE_SNAPSHOT`).
 */
export const monorepoSnapshotEnvironment: EnvironmentSpec = {
  id: "monorepo",
  description: "Pre-baked acme/monorepo snapshot at /home/user/workspace/monorepo.",
  snapshot: MonorepoSnapshot,
  sandboxType: "default",
  repo: { owner: "acme", name: "monorepo", baseBranch: "main" },
  workdir: "/home/user/workspace/monorepo",
  setupCommands: ["bun install --frozen-lockfile"],
  match: { repositories: ["acme/monorepo"], labels: ["monorepo"] },
  limits: {
    maxSessionSeconds: 4 * 60 * 60,
    idleSeconds: 30 * 60,
    maxBudgetUsd: 25,
    maxTurns: 300,
  },
};
