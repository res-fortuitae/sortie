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
  model: "claude-sonnet-5-6",
  effort: "medium",
  instructions,
  skills: { verify },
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
  result: CodeResult,
});
