/// <reference path="../raw.d.ts" />
import { CodeResult } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import explorer from "./subagents/explorer.md?raw";
import instructions from "./instructions.md?raw";
import { claraSkills } from "./skills.ts";

export default defineAgent({
  name: "clara",
  description: "Maintains evidence-backed product legal drafts, subprocessor records, and human review tracking.",
  environment: "sample",
  // Access still requires a GitHub App installation on the selected repository.
  repositories: ["res-fortuitae/*", "StvyaSharma/*"],
  allowAgentSource: true,
  auth: "boat",
  model: "opus",
  effort: "medium",
  instructions,
  skills: claraSkills,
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
  handoffs: ["reviewer"],
  result: CodeResult,
});
