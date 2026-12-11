/// <reference path="../raw.d.ts" />
/** Static text imports preserve the complete upstream skill tree in the Worker bundle. */
import verifyCandidate from "./skills/verify-candidate/SKILL.md?raw";
import type { SkillFiles } from "../src/Define.ts";
import file0 from "./skills/baseline-ui/LICENSE?raw";
import file1 from "./skills/baseline-ui/SKILL.md?raw";
import file2 from "./skills/component-canvas/LICENSE?raw";
import file3 from "./skills/component-canvas/SKILL.md?raw";
import file4 from "./skills/create-canvas/LICENSE?raw";
import file5 from "./skills/create-canvas/SKILL.md?raw";
import file6 from "./skills/create-design-md/LICENSE?raw";
import file7 from "./skills/create-design-md/SKILL.md?raw";
import file8 from "./skills/device-frames/LICENSE?raw";
import file9 from "./skills/device-frames/SKILL.md?raw";
import file10 from "./skills/extract-taste/LICENSE?raw";
import file11 from "./skills/extract-taste/SKILL.md?raw";
import file12 from "./skills/extract-taste/canvas/canvas.js?raw";
import file13 from "./skills/extract-taste/canvas/index.html?raw";
import file14 from "./skills/extract-taste/measure.mjs?raw";
import file15 from "./skills/filming-software/LICENSE?raw";
import file16 from "./skills/filming-software/SKILL.md?raw";
import file17 from "./skills/fixing-accessibility/LICENSE?raw";
import file18 from "./skills/fixing-accessibility/SKILL.md?raw";
import file19 from "./skills/fixing-metadata/LICENSE?raw";
import file20 from "./skills/fixing-metadata/SKILL.md?raw";
import file21 from "./skills/fixing-motion-performance/LICENSE?raw";
import file22 from "./skills/fixing-motion-performance/SKILL.md?raw";
import file23 from "./skills/improve-ui/LICENSE?raw";
import file24 from "./skills/improve-ui/SKILL.md?raw";
import file25 from "./skills/improve-ui/agents/openai.yaml?raw";
import file26 from "./skills/improve-ui/references/plan-template.md?raw";
import file27 from "./skills/photographing-software/LICENSE?raw";
import file28 from "./skills/photographing-software/SKILL.md?raw";
import file29 from "./skills/session-reels/LICENSE?raw";
import file30 from "./skills/session-reels/SKILL.md?raw";
import file31 from "./skills/session-reels/export.ts?raw";
import file32 from "./skills/session-reels/feed.ts?raw";
import file33 from "./skills/session-reels/notes.ts?raw";
import file34 from "./skills/session-reels/page.css?raw";
import file35 from "./skills/session-reels/page.ts?raw";
import file36 from "./skills/session-reels/parse.ts?raw";
import file37 from "./skills/session-reels/redact.ts?raw";
import file38 from "./skills/session-reels/reel.ts?raw";
import file39 from "./skills/session-reels/render.ts?raw";
import file40 from "./skills/session-reels/review.ts?raw";
import file41 from "./skills/session-reels/serve.ts?raw";
import file42 from "./skills/session-reels/sessions.ts?raw";
import file43 from "./skills/session-reels/storyboard.ts?raw";
import file44 from "./skills/session-reels/test/security.mjs?raw";
import file45 from "./skills/ui-skills-root/LICENSE?raw";
import file46 from "./skills/ui-skills-root/SKILL.md?raw";
import file47 from "./skills/verify/SKILL.md?raw";

export const miloSkills: Readonly<Record<string, SkillFiles>> = {
  "baseline-ui": {
    "LICENSE": file0,
    "SKILL.md": file1,
  },
  "component-canvas": {
    "LICENSE": file2,
    "SKILL.md": file3,
  },
  "create-canvas": {
    "LICENSE": file4,
    "SKILL.md": file5,
  },
  "create-design-md": {
    "LICENSE": file6,
    "SKILL.md": file7,
  },
  "device-frames": {
    "LICENSE": file8,
    "SKILL.md": file9,
  },
  "extract-taste": {
    "LICENSE": file10,
    "SKILL.md": file11,
    "canvas/canvas.js": file12,
    "canvas/index.html": file13,
    "measure.mjs": file14,
  },
  "filming-software": {
    "LICENSE": file15,
    "SKILL.md": file16,
  },
  "fixing-accessibility": {
    "LICENSE": file17,
    "SKILL.md": file18,
  },
  "fixing-metadata": {
    "LICENSE": file19,
    "SKILL.md": file20,
  },
  "fixing-motion-performance": {
    "LICENSE": file21,
    "SKILL.md": file22,
  },
  "improve-ui": {
    "LICENSE": file23,
    "SKILL.md": file24,
    "agents/openai.yaml": file25,
    "references/plan-template.md": file26,
  },
  "photographing-software": {
    "LICENSE": file27,
    "SKILL.md": file28,
  },
  "session-reels": {
    "LICENSE": file29,
    "SKILL.md": file30,
    "export.ts": file31,
    "feed.ts": file32,
    "notes.ts": file33,
    "page.css": file34,
    "page.ts": file35,
    "parse.ts": file36,
    "redact.ts": file37,
    "reel.ts": file38,
    "render.ts": file39,
    "review.ts": file40,
    "serve.ts": file41,
    "sessions.ts": file42,
    "storyboard.ts": file43,
    "test/security.mjs": file44,
  },
  "ui-skills-root": {
    "LICENSE": file45,
    "SKILL.md": file46,
  },
  "verify": {
    "SKILL.md": file47,
  },
  "verify-candidate": {
    "SKILL.md": verifyCandidate,
  },
};
