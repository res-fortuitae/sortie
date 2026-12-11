/// <reference path="../raw.d.ts" />
import { githubReadTools } from "../mcp.ts";
import { LeadDecision } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import instructions from "./instructions.md?raw";
import featureDelivery from "./skills/feature-delivery/SKILL.md?raw";

export default defineAgent({
  name: "alex",
  description: "Coordinates evidence-led feature delivery, resolves blockers with Stvya, and presents a reviewed PR for release decisions.",
  environment: "sample",
  repositories: ["res-fortuitae/*", "StvyaSharma/*"],
  allowAgentSource: true,
  auth: "boat",
  model: "opus",
  effort: "medium",
  instructions,
  skills: { "feature-delivery": featureDelivery },
  tools: {
    builtin: ["Read", "Glob", "Grep", "Bash"],
    allow: ["Read", "Glob", "Grep", "Bash"],
  },
  mcp: {
    board: { allow: ["task_get", "task_note"] },
    linear: { allow: ["get_issue", "list_issues", "list_comments", "list_teams", "get_team", "list_projects", "get_project", "list_documents", "get_document", "list_issue_statuses", "list_issue_labels", "get_user", "list_users", "list_cycles"] },
    github: { allow: githubReadTools },
  },
  // The coordinator owns dispatch; a lead proposal cannot spawn another session.
  handoffs: [],
  git: { push: false, openPullRequest: false },
  result: LeadDecision,
});
