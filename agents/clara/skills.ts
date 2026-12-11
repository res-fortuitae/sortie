/// <reference path="../raw.d.ts" />
/** Static imports preserve selected upstream directories and the local drafting adaptation. */
import type { SkillFiles } from "../src/Define.ts";
import file0 from "./skills/ai-draft-challenge-review/LICENSE?raw";
import file1 from "./skills/ai-draft-challenge-review/SKILL.md?raw";
import file2 from "./skills/cookie-policy/LICENSE?raw";
import file3 from "./skills/cookie-policy/SKILL.md?raw";
import file4 from "./skills/cookie-policy/references/cookie-policy-expert.md?raw";
import file5 from "./skills/document-consistency-check/LICENSE?raw";
import file6 from "./skills/document-consistency-check/SKILL.md?raw";
import file7 from "./skills/policy-review-cycle-refresh/LICENSE?raw";
import file8 from "./skills/policy-review-cycle-refresh/SKILL.md?raw";
import file9 from "./skills/privacy-notice-gap-check/LICENSE?raw";
import file10 from "./skills/privacy-notice-gap-check/SKILL.md?raw";
import file11 from "./skills/privacy-policy/LICENSE?raw";
import file12 from "./skills/privacy-policy/SKILL.md?raw";
import file13 from "./skills/privacy-policy/references/privacy-policy-expert.md?raw";
import file14 from "./skills/product-legal-docs/LICENSE-NOTE.md?raw";
import file15 from "./skills/product-legal-docs/SKILL.md?raw";
import file16 from "./skills/product-legal-docs/references/document-sections.md?raw";
import file17 from "./skills/ropa-first-draft/LICENSE?raw";
import file18 from "./skills/ropa-first-draft/SKILL.md?raw";
import file19 from "./skills/subprocessor-register-update/LICENSE?raw";
import file20 from "./skills/subprocessor-register-update/SKILL.md?raw";
import file21 from "./skills/terms-of-service/LICENSE?raw";
import file22 from "./skills/terms-of-service/SKILL.md?raw";
import file23 from "./skills/terms-of-service/references/terms-of-service-expert.md?raw";
import file24 from "./skills/verify/SKILL.md?raw";

export const claraSkills: Readonly<Record<string, SkillFiles>> = {
  "ai-draft-challenge-review": {
    "LICENSE": file0,
    "SKILL.md": file1,
  },
  "cookie-policy": {
    "LICENSE": file2,
    "SKILL.md": file3,
    "references/cookie-policy-expert.md": file4,
  },
  "document-consistency-check": {
    "LICENSE": file5,
    "SKILL.md": file6,
  },
  "policy-review-cycle-refresh": {
    "LICENSE": file7,
    "SKILL.md": file8,
  },
  "privacy-notice-gap-check": {
    "LICENSE": file9,
    "SKILL.md": file10,
  },
  "privacy-policy": {
    "LICENSE": file11,
    "SKILL.md": file12,
    "references/privacy-policy-expert.md": file13,
  },
  "product-legal-docs": {
    "LICENSE-NOTE.md": file14,
    "SKILL.md": file15,
    "references/document-sections.md": file16,
  },
  "ropa-first-draft": {
    "LICENSE": file17,
    "SKILL.md": file18,
  },
  "subprocessor-register-update": {
    "LICENSE": file19,
    "SKILL.md": file20,
  },
  "terms-of-service": {
    "LICENSE": file21,
    "SKILL.md": file22,
    "references/terms-of-service-expert.md": file23,
  },
  "verify": {
    "SKILL.md": file24,
  },
};
