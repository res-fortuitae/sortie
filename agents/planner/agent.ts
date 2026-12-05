/// <reference path="../raw.d.ts" />
import { Plan } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import instructions from "./instructions.md?raw";
import triage from "./skills/triage/SKILL.md?raw";

export default defineAgent({
  name: "planner",
  description: "Turns a task into a reviewable implementation plan. Never edits files.",
  environment: "sample",
  // Access still requires a GitHub App installation on the selected repository.
  repositories: ["res-fortuitae/*", "StvyaSharma/*"],
  allowAgentSource: true,
  auth: "boat",
  model: "opus",
  effort: "high",
  instructions,
  skills: { triage },
  tools: {
    builtin: ["Read", "Glob", "Grep", "Bash"],
    allow: ["Read", "Glob", "Grep", "Bash(git log *)", "Bash(git diff *)", "Bash(git show *)", "Bash(git status)"],
  },
  mcp: { board: {}, linear: {}, github: {} },
  handoffs: ["coder"],
  limits: { maxTurns: 40, maxBudgetUsd: 5 },
  result: Plan,
});
