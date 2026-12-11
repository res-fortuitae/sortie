/// <reference path="../raw.d.ts" />
/** Static imports include each selected skill and all of its text assets. */
import verifyCandidate from "./skills/verify-candidate/SKILL.md?raw";
import type { SkillFiles } from "../src/Define.ts";
import file0 from "./skills/bug-report-forensics/EXAMPLES.md?raw";
import file1 from "./skills/bug-report-forensics/LICENSE?raw";
import file2 from "./skills/bug-report-forensics/SEVERITY.md?raw";
import file3 from "./skills/bug-report-forensics/SKILL.md?raw";
import file4 from "./skills/exploratory-charter/HEURISTICS.md?raw";
import file5 from "./skills/exploratory-charter/LICENSE?raw";
import file6 from "./skills/exploratory-charter/SKILL.md?raw";
import file7 from "./skills/property-based-testing/LICENSE?raw";
import file8 from "./skills/property-based-testing/README.md?raw";
import file9 from "./skills/property-based-testing/SKILL.md?raw";
import file10 from "./skills/property-based-testing/agents/openai.yaml?raw";
import file11 from "./skills/property-based-testing/assets/trail-of-bits-mark.svg?raw";
import file12 from "./skills/property-based-testing/references/generating.md?raw";
import file13 from "./skills/property-based-testing/references/interpreting-failures.md?raw";
import file14 from "./skills/property-based-testing/references/libraries.md?raw";
import file15 from "./skills/property-based-testing/references/refactoring.md?raw";
import file16 from "./skills/property-based-testing/references/reviewing.md?raw";
import file17 from "./skills/proptest-praxis/LICENSE?raw";
import file18 from "./skills/proptest-praxis/SKILL.md?raw";
import file19 from "./skills/proptest-praxis/agents/openai.yaml?raw";
import file20 from "./skills/proptest-praxis/references/domain-lenses.md?raw";
import file21 from "./skills/proptest-praxis/references/go.md?raw";
import file22 from "./skills/proptest-praxis/references/methods.md?raw";
import file23 from "./skills/proptest-praxis/references/python.md?raw";
import file24 from "./skills/proptest-praxis/references/rust-driver.md?raw";
import file25 from "./skills/proptest-praxis/references/rust.md?raw";
import file26 from "./skills/qa-evidence/LICENSE?raw";
import file27 from "./skills/qa-evidence/SKILL.md?raw";
import file28 from "./skills/risk-based-test-plan/LICENSE?raw";
import file29 from "./skills/risk-based-test-plan/RISK_MODEL.md?raw";
import file30 from "./skills/risk-based-test-plan/SKILL.md?raw";
import file31 from "./skills/verify/SKILL.md?raw";
import file32 from "./skills/verify-regression-tests/LICENSE?raw";
import file33 from "./skills/verify-regression-tests/SKILL.md?raw";
import file34 from "./skills/verify-regression-tests/agents/openai.yaml?raw";
import file35 from "./skills/verify-regression-tests/references/false-results.md?raw";
import file36 from "./skills/verify-regression-tests/references/safe-controls.md?raw";

export const irisSkills: Readonly<Record<string, SkillFiles>> = {
  "bug-report-forensics": {
    "EXAMPLES.md": file0,
    "LICENSE": file1,
    "SEVERITY.md": file2,
    "SKILL.md": file3,
  },
  "exploratory-charter": {
    "HEURISTICS.md": file4,
    "LICENSE": file5,
    "SKILL.md": file6,
  },
  "property-based-testing": {
    "LICENSE": file7,
    "README.md": file8,
    "SKILL.md": file9,
    "agents/openai.yaml": file10,
    "assets/trail-of-bits-mark.svg": file11,
    "references/generating.md": file12,
    "references/interpreting-failures.md": file13,
    "references/libraries.md": file14,
    "references/refactoring.md": file15,
    "references/reviewing.md": file16,
  },
  "proptest-praxis": {
    "LICENSE": file17,
    "SKILL.md": file18,
    "agents/openai.yaml": file19,
    "references/domain-lenses.md": file20,
    "references/go.md": file21,
    "references/methods.md": file22,
    "references/python.md": file23,
    "references/rust-driver.md": file24,
    "references/rust.md": file25,
  },
  "qa-evidence": {
    "LICENSE": file26,
    "SKILL.md": file27,
  },
  "risk-based-test-plan": {
    "LICENSE": file28,
    "RISK_MODEL.md": file29,
    "SKILL.md": file30,
  },
  "verify": {
    "SKILL.md": file31,
  },
  "verify-regression-tests": {
    "LICENSE": file32,
    "SKILL.md": file33,
    "agents/openai.yaml": file34,
    "references/false-results.md": file35,
    "references/safe-controls.md": file36,
  },
  "verify-candidate": {
    "SKILL.md": verifyCandidate,
  },
};
