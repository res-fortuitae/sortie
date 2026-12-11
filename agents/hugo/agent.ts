/// <reference path="../raw.d.ts" />
import { AgentResult } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import explorer from "./subagents/explorer.md?raw";
import instructions from "./instructions.md?raw";
import { hugoSkills } from "./skills.ts";

export default defineAgent({
  name: "hugo",
  description: "Connects product metrics, user evidence, and research to opportunities, hypotheses, and experiment plans.",
  environment: "sample",
  // Access still requires a GitHub App installation on the selected repository.
  repositories: ["res-fortuitae/*", "StvyaSharma/*"],
  allowAgentSource: true,
  auth: "boat",
  model: "opus",
  effort: "medium",
  instructions,
  skills: hugoSkills,
  tools: {
    builtin: ["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "TodoWrite", "Agent"],
    allow: ["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "TodoWrite", "Agent"],
  },
  subagents: {
    explorer: {
      description: "Read-only search of the codebase; returns the conclusion, not file dumps.",
      instructions: explorer,
      tools: ["Read", "Glob", "Grep", "Bash"],
      model: "haiku",
    },
  },
  permissionMode: "acceptEdits",
  git: { push: true, openPullRequest: true },
  mcp: { board: {}, linear: {}, github: {} },
  handoffs: ["planner", "coder", "reviewer"],
  result: AgentResult,
});
