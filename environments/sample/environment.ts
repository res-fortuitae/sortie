import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { SampleSnapshot } from "./snapshot.ts";

/** Default production repository, with generic Bun + Node tooling for the organization. */
export const sampleEnvironment: EnvironmentSpec = {
  id: "sample",
  description: "Organization repositories on a Bun + Node sandbox (default: res-fortuitae/sortie).",
  snapshot: SampleSnapshot,
  // 4 vCPU / 8 GB. On `small` (4 GB RAM + 2 GB swap, overcommit heuristic) oxlint's JS-plugin arena (one 6 GiB
  // mmap) fails with ENOMEM and panics; see docs/research/boat-filesystem-oxlint-triage.md.
  sandboxType: "default",
  repo: { owner: "res-fortuitae", name: "sortie", baseBranch: "main" },
  workdir: "/home/user/workspace/sortie",
  limits: {},
  setupCommands: [],
};
