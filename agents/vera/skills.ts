/// <reference path="../raw.d.ts" />
/** Static text imports preserve selected upstream skills and their complete asset trees. */
import type { SkillFiles } from "../src/Define.ts";
import file0 from "./skills/abusing-ci-cd-oidc/LICENSE?raw";
import file1 from "./skills/abusing-ci-cd-oidc/SKILL.md?raw";
import file2 from "./skills/agentic-actions-auditor/LICENSE?raw";
import file3 from "./skills/agentic-actions-auditor/SKILL.md?raw";
import file4 from "./skills/agentic-actions-auditor/agents/openai.yaml?raw";
import file5 from "./skills/agentic-actions-auditor/assets/trail-of-bits-mark.svg?raw";
import file6 from "./skills/agentic-actions-auditor/references/action-profiles.md?raw";
import file7 from "./skills/agentic-actions-auditor/references/cross-file-resolution.md?raw";
import file8 from "./skills/agentic-actions-auditor/references/foundations.md?raw";
import file9 from "./skills/agentic-actions-auditor/references/vector-a-env-var-intermediary.md?raw";
import file10 from "./skills/agentic-actions-auditor/references/vector-b-direct-expression-injection.md?raw";
import file11 from "./skills/agentic-actions-auditor/references/vector-c-cli-data-fetch.md?raw";
import file12 from "./skills/agentic-actions-auditor/references/vector-d-pr-target-checkout.md?raw";
import file13 from "./skills/agentic-actions-auditor/references/vector-e-error-log-injection.md?raw";
import file14 from "./skills/agentic-actions-auditor/references/vector-f-subshell-expansion.md?raw";
import file15 from "./skills/agentic-actions-auditor/references/vector-g-eval-of-ai-output.md?raw";
import file16 from "./skills/agentic-actions-auditor/references/vector-h-dangerous-sandbox-configs.md?raw";
import file17 from "./skills/agentic-actions-auditor/references/vector-i-wildcard-allowlists.md?raw";
import file18 from "./skills/attacking-oauth-oidc/LICENSE?raw";
import file19 from "./skills/attacking-oauth-oidc/SKILL.md?raw";
import file20 from "./skills/auditing-code-for-vulnerabilities/LICENSE?raw";
import file21 from "./skills/auditing-code-for-vulnerabilities/SKILL.md?raw";
import file22 from "./skills/auditing-code-for-vulnerabilities/references/bug-class-checklist.md?raw";
import file23 from "./skills/auditing-mcp-servers/LICENSE?raw";
import file24 from "./skills/auditing-mcp-servers/SKILL.md?raw";
import file25 from "./skills/auditing-supply-chain/LICENSE?raw";
import file26 from "./skills/auditing-supply-chain/SKILL.md?raw";
import file27 from "./skills/exploiting-ssrf/LICENSE?raw";
import file28 from "./skills/exploiting-ssrf/SKILL.md?raw";
import file29 from "./skills/fp-check/LICENSE?raw";
import file30 from "./skills/fp-check/SKILL.md?raw";
import file31 from "./skills/fp-check/agents/openai.yaml?raw";
import file32 from "./skills/fp-check/assets/trail-of-bits-mark.svg?raw";
import file33 from "./skills/fp-check/references/bug-class-verification.md?raw";
import file34 from "./skills/fp-check/references/deep-verification.md?raw";
import file35 from "./skills/fp-check/references/evidence-templates.md?raw";
import file36 from "./skills/fp-check/references/false-positive-patterns.md?raw";
import file37 from "./skills/fp-check/references/gate-reviews.md?raw";
import file38 from "./skills/fp-check/references/standard-verification.md?raw";
import file39 from "./skills/reporting-security-findings/LICENSE?raw";
import file40 from "./skills/reporting-security-findings/SKILL.md?raw";
import file41 from "./skills/reviewing-code-changes/LICENSE?raw";
import file42 from "./skills/reviewing-code-changes/SKILL.md?raw";
import file43 from "./skills/reviewing-cryptography/LICENSE?raw";
import file44 from "./skills/reviewing-cryptography/SKILL.md?raw";
import file45 from "./skills/securing-ai-systems/LICENSE?raw";
import file46 from "./skills/securing-ai-systems/SKILL.md?raw";
import file47 from "./skills/securing-ai-systems/references/ai-test-cases.md?raw";
import file48 from "./skills/sharp-edges/LICENSE?raw";
import file49 from "./skills/sharp-edges/SKILL.md?raw";
import file50 from "./skills/sharp-edges/agents/openai.yaml?raw";
import file51 from "./skills/sharp-edges/assets/trail-of-bits-mark.svg?raw";
import file52 from "./skills/sharp-edges/references/auth-patterns.md?raw";
import file53 from "./skills/sharp-edges/references/case-studies.md?raw";
import file54 from "./skills/sharp-edges/references/config-patterns.md?raw";
import file55 from "./skills/sharp-edges/references/crypto-apis.md?raw";
import file56 from "./skills/sharp-edges/references/lang-c.md?raw";
import file57 from "./skills/sharp-edges/references/lang-csharp.md?raw";
import file58 from "./skills/sharp-edges/references/lang-go.md?raw";
import file59 from "./skills/sharp-edges/references/lang-java.md?raw";
import file60 from "./skills/sharp-edges/references/lang-javascript.md?raw";
import file61 from "./skills/sharp-edges/references/lang-kotlin.md?raw";
import file62 from "./skills/sharp-edges/references/lang-php.md?raw";
import file63 from "./skills/sharp-edges/references/lang-python.md?raw";
import file64 from "./skills/sharp-edges/references/lang-ruby.md?raw";
import file65 from "./skills/sharp-edges/references/lang-rust.md?raw";
import file66 from "./skills/sharp-edges/references/lang-swift.md?raw";
import file67 from "./skills/sharp-edges/references/language-specific.md?raw";
import file68 from "./skills/variant-analysis/LICENSE?raw";
import file69 from "./skills/variant-analysis/SKILL.md?raw";
import file70 from "./skills/variant-analysis/agents/openai.yaml?raw";
import file71 from "./skills/variant-analysis/assets/trail-of-bits-mark.svg?raw";
import file72 from "./skills/variant-analysis/references/reporting.md?raw";
import file73 from "./skills/variant-analysis/references/root-cause.md?raw";
import file74 from "./skills/variant-analysis/references/searching.md?raw";
import file75 from "./skills/variant-analysis/references/triage.md?raw";
import file76 from "./skills/variant-analysis/resources/codeql/cpp.ql?raw";
import file77 from "./skills/variant-analysis/resources/codeql/go.ql?raw";
import file78 from "./skills/variant-analysis/resources/codeql/java.ql?raw";
import file79 from "./skills/variant-analysis/resources/codeql/javascript.ql?raw";
import file80 from "./skills/variant-analysis/resources/codeql/python.ql?raw";
import file81 from "./skills/variant-analysis/resources/semgrep/cpp.yaml?raw";
import file82 from "./skills/variant-analysis/resources/semgrep/go.yaml?raw";
import file83 from "./skills/variant-analysis/resources/semgrep/java.yaml?raw";
import file84 from "./skills/variant-analysis/resources/semgrep/javascript.yaml?raw";
import file85 from "./skills/variant-analysis/resources/semgrep/python.yaml?raw";
import file86 from "./skills/variant-analysis/resources/variant-report-template.md?raw";
import file87 from "./skills/verify/SKILL.md?raw";
import file88 from "./skills/vetting-agent-extensions/LICENSE?raw";
import file89 from "./skills/vetting-agent-extensions/SKILL.md?raw";
import file90 from "./skills/vulnerability-triage-brocards/LICENSE?raw";
import file91 from "./skills/vulnerability-triage-brocards/SKILL.md?raw";
import file92 from "./skills/vulnerability-triage-brocards/references/brocards-detail.md?raw";

export const veraSkills: Readonly<Record<string, SkillFiles>> = {
  "abusing-ci-cd-oidc": {
    "LICENSE": file0,
    "SKILL.md": file1,
  },
  "agentic-actions-auditor": {
    "LICENSE": file2,
    "SKILL.md": file3,
    "agents/openai.yaml": file4,
    "assets/trail-of-bits-mark.svg": file5,
    "references/action-profiles.md": file6,
    "references/cross-file-resolution.md": file7,
    "references/foundations.md": file8,
    "references/vector-a-env-var-intermediary.md": file9,
    "references/vector-b-direct-expression-injection.md": file10,
    "references/vector-c-cli-data-fetch.md": file11,
    "references/vector-d-pr-target-checkout.md": file12,
    "references/vector-e-error-log-injection.md": file13,
    "references/vector-f-subshell-expansion.md": file14,
    "references/vector-g-eval-of-ai-output.md": file15,
    "references/vector-h-dangerous-sandbox-configs.md": file16,
    "references/vector-i-wildcard-allowlists.md": file17,
  },
  "attacking-oauth-oidc": {
    "LICENSE": file18,
    "SKILL.md": file19,
  },
  "auditing-code-for-vulnerabilities": {
    "LICENSE": file20,
    "SKILL.md": file21,
    "references/bug-class-checklist.md": file22,
  },
  "auditing-mcp-servers": {
    "LICENSE": file23,
    "SKILL.md": file24,
  },
  "auditing-supply-chain": {
    "LICENSE": file25,
    "SKILL.md": file26,
  },
  "exploiting-ssrf": {
    "LICENSE": file27,
    "SKILL.md": file28,
  },
  "fp-check": {
    "LICENSE": file29,
    "SKILL.md": file30,
    "agents/openai.yaml": file31,
    "assets/trail-of-bits-mark.svg": file32,
    "references/bug-class-verification.md": file33,
    "references/deep-verification.md": file34,
    "references/evidence-templates.md": file35,
    "references/false-positive-patterns.md": file36,
    "references/gate-reviews.md": file37,
    "references/standard-verification.md": file38,
  },
  "reporting-security-findings": {
    "LICENSE": file39,
    "SKILL.md": file40,
  },
  "reviewing-code-changes": {
    "LICENSE": file41,
    "SKILL.md": file42,
  },
  "reviewing-cryptography": {
    "LICENSE": file43,
    "SKILL.md": file44,
  },
  "securing-ai-systems": {
    "LICENSE": file45,
    "SKILL.md": file46,
    "references/ai-test-cases.md": file47,
  },
  "sharp-edges": {
    "LICENSE": file48,
    "SKILL.md": file49,
    "agents/openai.yaml": file50,
    "assets/trail-of-bits-mark.svg": file51,
    "references/auth-patterns.md": file52,
    "references/case-studies.md": file53,
    "references/config-patterns.md": file54,
    "references/crypto-apis.md": file55,
    "references/lang-c.md": file56,
    "references/lang-csharp.md": file57,
    "references/lang-go.md": file58,
    "references/lang-java.md": file59,
    "references/lang-javascript.md": file60,
    "references/lang-kotlin.md": file61,
    "references/lang-php.md": file62,
    "references/lang-python.md": file63,
    "references/lang-ruby.md": file64,
    "references/lang-rust.md": file65,
    "references/lang-swift.md": file66,
    "references/language-specific.md": file67,
  },
  "variant-analysis": {
    "LICENSE": file68,
    "SKILL.md": file69,
    "agents/openai.yaml": file70,
    "assets/trail-of-bits-mark.svg": file71,
    "references/reporting.md": file72,
    "references/root-cause.md": file73,
    "references/searching.md": file74,
    "references/triage.md": file75,
    "resources/codeql/cpp.ql": file76,
    "resources/codeql/go.ql": file77,
    "resources/codeql/java.ql": file78,
    "resources/codeql/javascript.ql": file79,
    "resources/codeql/python.ql": file80,
    "resources/semgrep/cpp.yaml": file81,
    "resources/semgrep/go.yaml": file82,
    "resources/semgrep/java.yaml": file83,
    "resources/semgrep/javascript.yaml": file84,
    "resources/semgrep/python.yaml": file85,
    "resources/variant-report-template.md": file86,
  },
  "verify": {
    "SKILL.md": file87,
  },
  "vetting-agent-extensions": {
    "LICENSE": file88,
    "SKILL.md": file89,
  },
  "vulnerability-triage-brocards": {
    "LICENSE": file90,
    "SKILL.md": file91,
    "references/brocards-detail.md": file92,
  },
};
