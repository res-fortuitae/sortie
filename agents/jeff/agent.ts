/// <reference path="../raw.d.ts" />
import { githubReadTools } from "../mcp.ts";
import { CodeResult } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import explorer from "./subagents/explorer.md?raw";
import instructions from "./instructions.md?raw";
import { jeffSkills } from "./skills.ts";

export default defineAgent({
  name: "jeff",
  description: "Answers general questions, explains ideas clearly, teaches, and helps sharpen decisions.",
  environment: "sample",
  // Access still requires a GitHub App installation on the selected repository.
  repositories: ["res-fortuitae/*", "StvyaSharma/*"],
  allowAgentSource: true,
  auth: "boat",
  model: "opus",
  effort: "medium",
  instructions,
  skills: jeffSkills,
  tools: {
    builtin: ["Read", "Glob", "Grep", "Edit", "Write", "WebSearch", "WebFetch", "TodoWrite", "Agent", "Bash"],
    allow: ["Read", "Glob", "Grep", "Edit", "Write", "WebSearch", "WebFetch", "TodoWrite", "Agent", "Bash"],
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
  mcp: {
    board: { allow: ["task_get", "task_note"] },
    linear: { allow: ["get_issue", "list_issues", "list_comments", "list_teams", "get_team", "list_projects", "get_project", "list_documents", "get_document", "list_issue_statuses", "list_issue_labels", "get_user", "list_users", "list_cycles"] },
    github: { allow: githubReadTools },
  },
  handoffs: [],
  result: CodeResult,
});
