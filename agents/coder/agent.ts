/// <reference path="../raw.d.ts" />
import { CodeResult } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import explorer from "./subagents/explorer.md?raw";
import instructions from "./instructions.md?raw";
import verify from "./skills/verify/SKILL.md?raw";

export default defineAgent({
  name: "coder",
  description: "Implements a task on the session branch and verifies it.",
  environment: "sample",
  // Access still requires a GitHub App installation on the selected repository.
  repositories: ["res-fortuitae/*", "StvyaSharma/*"],
  allowAgentSource: true,
  auth: "boat",
  model: "sonnet",
  effort: "medium",
  instructions,
  skills: { verify },
  tools: {
    builtin: ["Read", "Glob", "Grep", "Edit", "Write", "Bash", "TodoWrite", "Agent"],
    allow: ["Read", "Glob", "Grep", "Edit", "Write", "Bash", "TodoWrite", "Agent"],
    deny: ["Bash(git push *)", "Bash(git remote *)", "Bash(gh *)"],
  },
  subagents: {
    explorer: {
      description: "Read-only search of the codebase; returns the conclusion, not file dumps.",
      instructions: explorer,
      tools: ["Read", "Glob", "Grep"],
      model: "haiku",
    },
  },
  permissionMode: "acceptEdits",
  git: { push: true, openPullRequest: true },
  mcp: { board: {}, linear: {}, github: {} },
  handoffs: ["reviewer"],
  limits: { maxTurns: 200, maxBudgetUsd: 20 },
  result: CodeResult,
});
