/// <reference path="../raw.d.ts" />
import { AgentResult } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import explorer from "./subagents/explorer.md?raw";
import instructions from "./instructions.md?raw";
import { felixSkills } from "./skills.ts";

export default defineAgent({
  name: "felix",
  description: "Designs and builds polished interfaces with purposeful motion and precise interaction details.",
  environment: "sample",
  // Access still requires a GitHub App installation on the selected repository.
  repositories: ["res-fortuitae/*", "StvyaSharma/*"],
  allowAgentSource: true,
  auth: "boat",
  model: "claude-opus-5-6",
  effort: "medium",
  instructions,
  skills: felixSkills,
  subagents: {
    explorer: {
      description: "Read-only search of the codebase; returns the conclusion, not file dumps.",
      instructions: explorer,
      model: "haiku",
    },
  },
  permissionMode: "acceptEdits",
  git: { push: true, openPullRequest: true },
  mcp: { board: {}, linear: {}, github: {} },
  handoffs: ["reviewer"],
  result: AgentResult,
});
