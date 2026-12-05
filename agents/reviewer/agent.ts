/// <reference path="../raw.d.ts" />
import { githubReadTools } from "../mcp.ts";
import { Review } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import instructions from "./instructions.md?raw";
import reviewDiff from "./skills/review-diff/SKILL.md?raw";

export default defineAgent({
  name: "reviewer",
  description: "Reviews the diff on the session branch. Read-only.",
  environment: "sample",
  // Access still requires a GitHub App installation on the selected repository.
  repositories: ["res-fortuitae/*", "StvyaSharma/*"],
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
  mcp: { board: {}, linear: { allow: ["get_issue", "list_issues", "list_comments", "list_teams", "get_team", "list_projects", "get_project", "list_documents", "get_document", "list_issue_statuses", "list_issue_labels", "get_user", "list_users", "list_cycles"] }, github: { allow: githubReadTools } },
  handoffs: ["coder"],
  limits: { maxTurns: 60, maxBudgetUsd: 8 },
  result: Review,
});
