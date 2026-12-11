/// <reference path="../raw.d.ts" />
/** Static imports preserve selected upstream skill directories and the local funnel adaptation. */
import verifyCandidate from "./skills/verify-candidate/SKILL.md?raw";
import type { SkillFiles } from "../src/Define.ts";
import file0 from "./skills/analyzing-funnel-correlation/LICENSE?raw";
import file1 from "./skills/analyzing-funnel-correlation/SKILL.md?raw";
import file2 from "./skills/analyzing-survey-responses/LICENSE?raw";
import file3 from "./skills/analyzing-survey-responses/SKILL.md?raw";
import file4 from "./skills/analyzing-survey-responses/references/response-querying.md?raw";
import file5 from "./skills/auditing-tracking-coverage/LICENSE?raw";
import file6 from "./skills/auditing-tracking-coverage/SKILL.md?raw";
import file7 from "./skills/cohort-analysis/LICENSE?raw";
import file8 from "./skills/cohort-analysis/SKILL.md?raw";
import file9 from "./skills/define-hypothesis/HISTORY.md?raw";
import file10 from "./skills/define-hypothesis/LICENSE?raw";
import file11 from "./skills/define-hypothesis/SKILL.md?raw";
import file12 from "./skills/define-hypothesis/evals/trigger-fixtures.json?raw";
import file13 from "./skills/define-hypothesis/references/EXAMPLE.md?raw";
import file14 from "./skills/define-hypothesis/references/TEMPLATE.md?raw";
import file15 from "./skills/discovery-research-synthesis/LICENSE?raw";
import file16 from "./skills/discovery-research-synthesis/README.md?raw";
import file17 from "./skills/discovery-research-synthesis/SKILL.md?raw";
import file18 from "./skills/discovery-research-synthesis/references/common-discovery-synthesis-failures.md?raw";
import file19 from "./skills/discovery-research-synthesis/references/from-pattern-to-product-implication.md?raw";
import file20 from "./skills/discovery-research-synthesis/references/pattern-naming-patterns.md?raw";
import file21 from "./skills/discovery-research-synthesis/references/research-types-and-when-each-fits.md?raw";
import file22 from "./skills/discovery-research-synthesis/references/synthesis-review-and-validation.md?raw";
import file23 from "./skills/discovery-research-synthesis/references/synthesis-sequence-walkthrough.md?raw";
import file24 from "./skills/discovery-research-synthesis/references/tagging-and-clustering-discipline.md?raw";
import file25 from "./skills/discovery-research-synthesis/references/when-to-gather-more-data.md?raw";
import file26 from "./skills/discovery-research-synthesis/references/writing-for-decisions-not-decks.md?raw";
import file27 from "./skills/finding-replay-for-issue/LICENSE?raw";
import file28 from "./skills/finding-replay-for-issue/SKILL.md?raw";
import file29 from "./skills/finding-sessions-to-watch/LICENSE?raw";
import file30 from "./skills/finding-sessions-to-watch/SKILL.md?raw";
import file31 from "./skills/funnel-conversion-check/LICENSE?raw";
import file32 from "./skills/funnel-conversion-check/SKILL.md?raw";
import file33 from "./skills/funnel-conversion-check/references/cohort-query.sql?raw";
import file34 from "./skills/investigate-metric/LICENSE?raw";
import file35 from "./skills/investigate-metric/SKILL.md?raw";
import file36 from "./skills/investigate-metric/references/box-plot-playbook.md?raw";
import file37 from "./skills/investigate-metric/references/code-changes.md?raw";
import file38 from "./skills/investigate-metric/references/common-causes.md?raw";
import file39 from "./skills/investigate-metric/references/funnel-playbook.md?raw";
import file40 from "./skills/investigate-metric/references/lifecycle-playbook.md?raw";
import file41 from "./skills/investigate-metric/references/paths-playbook.md?raw";
import file42 from "./skills/investigate-metric/references/retention-playbook.md?raw";
import file43 from "./skills/investigate-metric/references/scored-anomalies.md?raw";
import file44 from "./skills/investigate-metric/references/shared-patterns.md?raw";
import file45 from "./skills/investigate-metric/references/stickiness-playbook.md?raw";
import file46 from "./skills/investigate-metric/references/trend-playbook.md?raw";
import file47 from "./skills/investigate-metric/references/what-stands-out.md?raw";
import file48 from "./skills/investigate-metric/scripts/breakdown_attribution.py?raw";
import file49 from "./skills/investigate-metric/scripts/compare_to_prior_periods.py?raw";
import file50 from "./skills/investigating-error-issue/LICENSE?raw";
import file51 from "./skills/investigating-error-issue/SKILL.md?raw";
import file52 from "./skills/investigating-replay/LICENSE?raw";
import file53 from "./skills/investigating-replay/SKILL.md?raw";
import file54 from "./skills/measure-experiment-design/HISTORY.md?raw";
import file55 from "./skills/measure-experiment-design/LICENSE?raw";
import file56 from "./skills/measure-experiment-design/SKILL.md?raw";
import file57 from "./skills/measure-experiment-design/evals/output-scenarios/onboarding-checklist.md?raw";
import file58 from "./skills/measure-experiment-design/evals/output-scenarios/paywall-pricing.md?raw";
import file59 from "./skills/measure-experiment-design/evals/trigger-fixtures.json?raw";
import file60 from "./skills/measure-experiment-design/references/EXAMPLE.md?raw";
import file61 from "./skills/measure-experiment-design/references/TEMPLATE.md?raw";
import file62 from "./skills/opportunity-solution-tree/LICENSE?raw";
import file63 from "./skills/opportunity-solution-tree/SKILL.md?raw";
import file64 from "./skills/triaging-error-issues/LICENSE?raw";
import file65 from "./skills/triaging-error-issues/SKILL.md?raw";
import file66 from "./skills/verify/SKILL.md?raw";

export const hugoSkills: Readonly<Record<string, SkillFiles>> = {
  "analyzing-funnel-correlation": {
    "LICENSE": file0,
    "SKILL.md": file1,
  },
  "analyzing-survey-responses": {
    "LICENSE": file2,
    "SKILL.md": file3,
    "references/response-querying.md": file4,
  },
  "auditing-tracking-coverage": {
    "LICENSE": file5,
    "SKILL.md": file6,
  },
  "cohort-analysis": {
    "LICENSE": file7,
    "SKILL.md": file8,
  },
  "define-hypothesis": {
    "HISTORY.md": file9,
    "LICENSE": file10,
    "SKILL.md": file11,
    "evals/trigger-fixtures.json": file12,
    "references/EXAMPLE.md": file13,
    "references/TEMPLATE.md": file14,
  },
  "discovery-research-synthesis": {
    "LICENSE": file15,
    "README.md": file16,
    "SKILL.md": file17,
    "references/common-discovery-synthesis-failures.md": file18,
    "references/from-pattern-to-product-implication.md": file19,
    "references/pattern-naming-patterns.md": file20,
    "references/research-types-and-when-each-fits.md": file21,
    "references/synthesis-review-and-validation.md": file22,
    "references/synthesis-sequence-walkthrough.md": file23,
    "references/tagging-and-clustering-discipline.md": file24,
    "references/when-to-gather-more-data.md": file25,
    "references/writing-for-decisions-not-decks.md": file26,
  },
  "finding-replay-for-issue": {
    "LICENSE": file27,
    "SKILL.md": file28,
  },
  "finding-sessions-to-watch": {
    "LICENSE": file29,
    "SKILL.md": file30,
  },
  "funnel-conversion-check": {
    "LICENSE": file31,
    "SKILL.md": file32,
    "references/cohort-query.sql": file33,
  },
  "investigate-metric": {
    "LICENSE": file34,
    "SKILL.md": file35,
    "references/box-plot-playbook.md": file36,
    "references/code-changes.md": file37,
    "references/common-causes.md": file38,
    "references/funnel-playbook.md": file39,
    "references/lifecycle-playbook.md": file40,
    "references/paths-playbook.md": file41,
    "references/retention-playbook.md": file42,
    "references/scored-anomalies.md": file43,
    "references/shared-patterns.md": file44,
    "references/stickiness-playbook.md": file45,
    "references/trend-playbook.md": file46,
    "references/what-stands-out.md": file47,
    "scripts/breakdown_attribution.py": file48,
    "scripts/compare_to_prior_periods.py": file49,
  },
  "investigating-error-issue": {
    "LICENSE": file50,
    "SKILL.md": file51,
  },
  "investigating-replay": {
    "LICENSE": file52,
    "SKILL.md": file53,
  },
  "measure-experiment-design": {
    "HISTORY.md": file54,
    "LICENSE": file55,
    "SKILL.md": file56,
    "evals/output-scenarios/onboarding-checklist.md": file57,
    "evals/output-scenarios/paywall-pricing.md": file58,
    "evals/trigger-fixtures.json": file59,
    "references/EXAMPLE.md": file60,
    "references/TEMPLATE.md": file61,
  },
  "opportunity-solution-tree": {
    "LICENSE": file62,
    "SKILL.md": file63,
  },
  "triaging-error-issues": {
    "LICENSE": file64,
    "SKILL.md": file65,
  },
  "verify": {
    "SKILL.md": file66,
  },
  "verify-candidate": {
    "SKILL.md": verifyCandidate,
  },
};
