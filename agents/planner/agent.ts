/// <reference path="../raw.d.ts" />
import { Plan } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import instructions from "./instructions.md?raw";
import triage from "./skills/triage/SKILL.md?raw";

export default defineAgent({
  name: "planner",
  description: "Turns a task into a reviewable implementation plan. Never edits files.",
  environment: "sample",
  // The environment's repository by default; a trigger may name any other `res-fortuitae` repository.
  repositories: ["res-fortuitae/*"],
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
  mcp: { board: {} },
  handoffs: ["coder"],
  limits: { maxTurns: 40, maxBudgetUsd: 5 },
  result: Plan,
});
