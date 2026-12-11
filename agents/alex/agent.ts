/// <reference path="../raw.d.ts" />
import { LeadDecision } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import instructions from "./instructions.md?raw";
import explorer from "./subagents/explorer.md?raw";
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
  mcp: { board: {}, linear: {}, github: {} },
  permissionMode: "acceptEdits",
  // The coordinator owns dispatch; a lead proposal cannot spawn another session.
  handoffs: [],
  // Editing tools need a way off the VM; the coordinator still owns pull requests.
  git: { push: true, openPullRequest: false },
  result: LeadDecision,
});
