/// <reference path="../raw.d.ts" />
import { githubReadTools } from "../mcp.ts";
import { WorkflowAttestation } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import instructions from "./instructions.md?raw";
import verifyCandidate from "./skills/verify-candidate/SKILL.md?raw";

export default defineAgent({
  name: "milo-review",
  description: "Reviews keyboard access, accessible semantics, responsive behavior, and interface states at an exact candidate commit.",
  environment: "sample",
  repositories: ["res-fortuitae/*", "StvyaSharma/*"],
  allowAgentSource: true,
  auth: "boat",
  model: "opus",
  effort: "medium",
  instructions,
  skills: { "verify-candidate": verifyCandidate },
  tools: {
    builtin: ["Read", "Glob", "Grep", "Bash"],
    allow: ["Read", "Glob", "Grep", "Bash"],
  },
  mcp: {
    board: { allow: ["task_get", "task_note"] },
    linear: { allow: ["get_issue", "list_issues", "list_comments", "get_document", "list_documents"] },
    github: { allow: githubReadTools },
  },
  git: { push: false, openPullRequest: false },
  handoffs: [],
  result: WorkflowAttestation,
});
