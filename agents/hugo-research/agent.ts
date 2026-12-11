/// <reference path="../raw.d.ts" />
import review from "../hugo-review/agent.ts";
import { CodeResult } from "../results.ts";
import { defineAgent } from "../src/Define.ts";
import instructions from "./instructions.md?raw";
import research from "./skills/research/SKILL.md?raw";

export default defineAgent({
  ...review.input,
  name: "hugo-research",
  description: "Read-only product discovery and measurement research for the Board workflow.",
  instructions,
  skills: { research },
  result: CodeResult,
});
