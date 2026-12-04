import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { SampleSnapshot } from "./snapshot.ts";

/** The default environment: `acme/sample`, served by the local fake GitHub. */
export const sampleEnvironment: EnvironmentSpec = {
  id: "sample",
  description: "Sample repository (acme/sample) on a Bun + Node sandbox.",
  snapshot: SampleSnapshot,
  sandboxType: "small",
  repo: { owner: "acme", name: "sample", baseBranch: "main" },
  workdir: "/home/user/workspace/sample",
  setupCommands: [],
  match: { teams: ["ENG"] },
  limits: {
    maxSessionSeconds: 4 * 60 * 60,
    idleSeconds: 30 * 60,
    maxBudgetUsd: 10,
    maxTurns: 200,
  },
};
