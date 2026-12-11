# Security skills

Selected after a Sonnet review of both repositories for a security engineer in Sortie's agent swarm. Vera also retains the local `verify` skill.

Imported 76 source files unchanged from 16 whole skill directories. Verified every source file and root license against the pinned Git blob hashes. Added 16 license copies; `skills.ts` bundles all 93 files as text. No upstream helpers were executed.

## Sources and attribution

- Tri Luu, secskills: https://github.com/trilwu/secskills/tree/ca53957bcd8e3b83b5d4d190bb3ad008a4f15c84 — MIT, Copyright (c) 2025 Tri Luu.
- Trail of Bits and the authors credited in the source metadata: https://github.com/trailofbits/skills/tree/149d7b21f4067765b82e67029730b42d228ef4b4 — CC BY-SA 4.0. These imported materials remain under that license; see the LICENSE in each selected skill. Original attribution and metadata are preserved.

## Selection

| Repository | Skill | Original directory | Source files |
| --- | --- | --- | --- |
| secskills | reviewing-code-changes | `secskills-core/skills/reviewing-code-changes` | 1 |
| secskills | auditing-code-for-vulnerabilities | `secskills-core/skills/auditing-code-for-vulnerabilities` | 2 |
| secskills | reporting-security-findings | `secskills-core/skills/reporting-security-findings` | 1 |
| secskills | securing-ai-systems | `secskills-core/skills/securing-ai-systems` | 2 |
| secskills | auditing-mcp-servers | `secskills-core/skills/auditing-mcp-servers` | 1 |
| secskills | vetting-agent-extensions | `secskills-core/skills/vetting-agent-extensions` | 1 |
| secskills | auditing-supply-chain | `secskills-core/skills/auditing-supply-chain` | 1 |
| secskills | reviewing-cryptography | `secskills-core/skills/reviewing-cryptography` | 1 |
| secskills | attacking-oauth-oidc | `secskills-offense/skills/attacking-oauth-oidc` | 1 |
| secskills | exploiting-ssrf | `secskills-offense/skills/exploiting-ssrf` | 1 |
| secskills | abusing-ci-cd-oidc | `secskills-offense/skills/abusing-ci-cd-oidc` | 1 |
| trailofbits | fp-check | `plugins/fp-check/skills/fp-check` | 9 |
| trailofbits | vulnerability-triage-brocards | `plugins/vulnerability-triage-brocards/skills/vulnerability-triage-brocards` | 2 |
| trailofbits | variant-analysis | `plugins/variant-analysis/skills/variant-analysis` | 18 |
| trailofbits | agentic-actions-auditor | `plugins/agentic-actions-auditor/skills/agentic-actions-auditor` | 15 |
| trailofbits | sharp-edges | `plugins/sharp-edges/skills/sharp-edges` | 19 |

The set covers diff and repository audits, false-positive triage, variant analysis, reporting, AI/MCP/extension security, agentic CI, supply chains, crypto and authentication boundaries. OAuth, SSRF and CI OIDC material is included as a defensive review and bounded local-test reference. Broad post-exploitation, malware/reversing, smart-contract-specific scanners, and unrelated plugins are excluded.

## Runtime compatibility

These are skill-directory imports, not full plugin installations. Plugin-root hooks, workflows, commands and custom agents are not installed. In particular, fp-check deep verification agents, optional sharp-edges agents, and variant-analysis companion workflows are unavailable. Vera can gather evidence in the main context; that is not an independent multi-agent verification run.

No scanners, browser, external service credentials, network testing environment or disclosure channel are configured by this import. Missing tooling and unresolved claims must remain explicit. Skills do not enlarge the agent tool policy. Upstream third-party URL proxy recipes must not receive private URLs or contents; Vera uses approved sources directly.

Keep security findings in the structured result unless a report artifact is requested. Reports written into the checkout can be committed by Sortie. Review destination visibility before sending sensitive details to PRs, issues, Board or Linear.

Sortie-specific routing and operating boundaries live in instructions.md; imported content and frontmatter are unchanged. Refresh from explicit source revisions and regenerate imports and this notice when updating.
