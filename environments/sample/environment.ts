import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { SampleSnapshot } from "./snapshot.ts";

/** Default production repository, with generic Bun + Node tooling for the organization. */
export const sampleEnvironment: EnvironmentSpec = {
  id: "sample",
  description: "Organization repositories on a Bun + Node sandbox (default: res-fortuitae/sortie).",
  snapshot: SampleSnapshot,
  sandboxType: "small",
  repo: { owner: "res-fortuitae", name: "sortie", baseBranch: "main" },
  workdir: "/home/user/workspace/sortie",
  setupCommands: [],
  limits: {
    maxSessionSeconds: 4 * 60 * 60,
    maxBudgetUsd: 10,
    maxTurns: 200,
  },
};
