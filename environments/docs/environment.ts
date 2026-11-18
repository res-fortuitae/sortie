import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { DocsAgentVm } from "./vm.ts";

/** Marker the setup command writes (outside the repo, so it is never committed). */
export const DOCS_SETUP_MARKER = "/tmp/sortie-setup-docs.marker";

/**
 * The documentation repository (`acme/docs`): a lighter Node-only image.
 * Routed by team `DOCS` or the label `env:docs`.
 */
export const docsEnvironment: EnvironmentSpec = {
  id: "docs",
  description: "Documentation repository (acme/docs) on a Node 24 image.",
  image: DocsAgentVm,
  repo: { owner: "acme", name: "docs", baseBranch: "main" },
  workdir: "/workspace/docs",
  setupCommands: [`echo setup-docs > ${DOCS_SETUP_MARKER}`],
  match: { teams: ["DOCS"], repositories: ["acme/docs"] },
  limits: {
    maxSessionSeconds: 2 * 60 * 60,
    idleSeconds: 30 * 60,
    maxBudgetUsd: 5,
    maxTurns: 100,
  },
};
