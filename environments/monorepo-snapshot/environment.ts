import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { MonorepoAgentVm } from "./vm.ts";

/**
 * EXAMPLE — not in the `environments` registry. To enable it, add it to
 * `environments` in `../index.ts` and its Layer to `../images.ts`.
 */
export const monorepoSnapshotEnvironment: EnvironmentSpec = {
  id: "monorepo",
  description: "Pre-baked acme/monorepo snapshot at /workspace/monorepo.",
  image: MonorepoAgentVm,
  repo: { owner: "acme", name: "monorepo", baseBranch: "main" },
  workdir: "/workspace/monorepo",
  setupCommands: ["bun install --frozen-lockfile"],
  match: { repositories: ["acme/monorepo"], labels: ["monorepo"] },
  limits: {
    maxSessionSeconds: 4 * 60 * 60,
    idleSeconds: 30 * 60,
    maxBudgetUsd: 25,
    maxTurns: 300,
  },
};
