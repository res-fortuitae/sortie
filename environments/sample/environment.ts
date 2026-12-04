import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { SampleSnapshot } from "./snapshot.ts";

/** `acme/sample`, served by the local fake GitHub. */
export const sampleEnvironment: EnvironmentSpec = {
  id: "sample",
  description: "Sample repository (acme/sample) on a Bun + Node sandbox.",
  snapshot: SampleSnapshot,
  sandboxType: "small",
  repo: { owner: "acme", name: "sample", baseBranch: "main" },
  workdir: "/home/user/workspace/sample",
  setupCommands: [],
  limits: {
    maxSessionSeconds: 4 * 60 * 60,
    maxBudgetUsd: 10,
    maxTurns: 200,
  },
};
