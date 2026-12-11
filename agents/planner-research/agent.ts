/// <reference path="../raw.d.ts" />
import planner from "../planner/agent.ts";
import research from "../hugo-research/agent.ts";
import { defineAgent } from "../src/Define.ts";
import instructions from "./instructions.md?raw";
import triage from "./skills/triage/SKILL.md?raw";

export default defineAgent({
  ...planner.input,
  name: "planner-research",
  description: "Read-only feasibility planning under the Board coordinator.",
  instructions,
  skills: { triage },
  mcp: research.input.mcp ?? {},
  handoffs: [],
  git: { push: false, openPullRequest: false },
});
