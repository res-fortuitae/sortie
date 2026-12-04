/// <reference path="../raw.d.ts" />
import { Review } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import instructions from "./instructions.md?raw";
import reviewDiff from "./skills/review-diff/SKILL.md?raw";

export default defineAgent({
  name: "reviewer",
  description: "Reviews the diff on the session branch. Read-only.",
  environment: "sample",
  // The environment's repository by default; a trigger may name any other `res-fortuitae` repository.
  repositories: ["res-fortuitae/*"],
  allowAgentSource: true,
  auth: "boat",
  model: "opus",
  effort: "high",
  instructions,
  skills: { "review-diff": reviewDiff },
  tools: {
    builtin: ["Read", "Glob", "Grep", "Bash"],
    allow: ["Read", "Glob", "Grep", "Bash(git diff *)", "Bash(git log *)", "Bash(git show *)"],
  },
  mcp: { board: {}, linear: { allow: ["get_issue", "list_comments"] } },
  handoffs: ["coder"],
  limits: { maxTurns: 60, maxBudgetUsd: 8 },
  result: Review,
});
