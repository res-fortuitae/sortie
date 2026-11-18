import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { SampleAgentVm } from "./vm.ts";

/** The default environment: `acme/sample`, served by the local fake GitHub. */
export const sampleEnvironment: EnvironmentSpec = {
  id: "sample",
  description: "Sample repository (acme/sample) on a Bun + Node 24 image.",
  image: SampleAgentVm,
  repo: { owner: "acme", name: "sample", baseBranch: "main" },
  workdir: "/workspace/sample",
  setupCommands: [],
  match: { teams: ["ENG"] },
  limits: {
    maxSessionSeconds: 4 * 60 * 60,
    idleSeconds: 30 * 60,
    maxBudgetUsd: 10,
    maxTurns: 200,
  },
};
