/// <reference path="../raw.d.ts" />
/** Complete pinned skill contents, bundled as text assets. */
import type { SkillFiles } from "../src/Define.ts";
import file0 from "./skills/grill-me/LICENSE?raw";
import file1 from "./skills/grill-me/SKILL.md?raw";
import file2 from "./skills/grill-me/agents/openai.yaml?raw";
import file3 from "./skills/grilling/LICENSE?raw";
import file4 from "./skills/grilling/SKILL.md?raw";
import file5 from "./skills/grilling/agents/openai.yaml?raw";
import file6 from "./skills/teach/GLOSSARY-FORMAT.md?raw";
import file7 from "./skills/teach/LEARNING-RECORD-FORMAT.md?raw";
import file8 from "./skills/teach/LICENSE?raw";
import file9 from "./skills/teach/MISSION-FORMAT.md?raw";
import file10 from "./skills/teach/RESOURCES-FORMAT.md?raw";
import file11 from "./skills/teach/SKILL.md?raw";
import file12 from "./skills/teach/agents/openai.yaml?raw";
import file13 from "./skills/to-questionnaire/LICENSE?raw";
import file14 from "./skills/to-questionnaire/SKILL.md?raw";
import file15 from "./skills/to-questionnaire/agents/openai.yaml?raw";
import file16 from "./skills/verify/SKILL.md?raw";
import file17 from "./skills/wait-what/LICENSE?raw";
import file18 from "./skills/wait-what/SKILL.md?raw";
import file19 from "./skills/wait-what/agents/openai.yaml?raw";

export const jeffSkills: Readonly<Record<string, SkillFiles>> = {
  "grill-me": {
    "LICENSE": file0,
    "SKILL.md": file1,
    "agents/openai.yaml": file2,
  },
  "grilling": {
    "LICENSE": file3,
    "SKILL.md": file4,
    "agents/openai.yaml": file5,
  },
  "teach": {
    "GLOSSARY-FORMAT.md": file6,
    "LEARNING-RECORD-FORMAT.md": file7,
    "LICENSE": file8,
    "MISSION-FORMAT.md": file9,
    "RESOURCES-FORMAT.md": file10,
    "SKILL.md": file11,
    "agents/openai.yaml": file12,
  },
  "to-questionnaire": {
    "LICENSE": file13,
    "SKILL.md": file14,
    "agents/openai.yaml": file15,
  },
  "verify": {
    "SKILL.md": file16,
  },
  "wait-what": {
    "LICENSE": file17,
    "SKILL.md": file18,
    "agents/openai.yaml": file19,
  },
};
