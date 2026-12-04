import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { DocsSnapshot } from "./snapshot.ts";

/** Marker the setup command writes (outside the repo, so it is never committed). */
export const DOCS_SETUP_MARKER = "/tmp/sortie-setup-docs.marker";

/**
 * The documentation repository (`acme/docs`): a lighter Node-only snapshot.
 */
export const docsEnvironment: EnvironmentSpec = {
  id: "docs",
  description: "Documentation repository (acme/docs) on a Node-only sandbox.",
  snapshot: DocsSnapshot,
  sandboxType: "small",
  repo: { owner: "acme", name: "docs", baseBranch: "main" },
  workdir: "/home/user/workspace/docs",
  setupCommands: [`echo setup-docs > ${DOCS_SETUP_MARKER}`],
  limits: {
    maxSessionSeconds: 2 * 60 * 60,
    maxBudgetUsd: 5,
    maxTurns: 100,
  },
};
