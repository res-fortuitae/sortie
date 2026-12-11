# QA skills

Selected after Sonnet assessed all five requested sources for the Sortie swarm. Imported 28 files unchanged from six whole upstream skill directories, plus six root license copies. Added the adapted local qa-evidence skill with its own MIT license copy and retained local verify. All 37 skill files are statically bundled as text.

Every unchanged source file, copied license, and adaptation source was verified against the pinned Git blob hashes. No upstream scripts were executed.

## Unchanged imports

| Source | Revision | Original directory | Files excluding copied license |
| --- | --- | --- | --- |
| [trailofbits/skills](https://github.com/trailofbits/skills/tree/149d7b21f4067765b82e67029730b42d228ef4b4/plugins/property-based-testing/skills/property-based-testing) | `149d7b21f4067765b82e67029730b42d228ef4b4` | `plugins/property-based-testing/skills/property-based-testing` | 9 |
| [rcptrkr/qa-skills](https://github.com/rcptrkr/qa-skills/tree/8757aab2f5e1834be351eeb497bb3e7cf6991e9d/plugins/qa-essentials/skills/risk-based-test-plan) | `8757aab2f5e1834be351eeb497bb3e7cf6991e9d` | `plugins/qa-essentials/skills/risk-based-test-plan` | 2 |
| [rcptrkr/qa-skills](https://github.com/rcptrkr/qa-skills/tree/8757aab2f5e1834be351eeb497bb3e7cf6991e9d/plugins/qa-essentials/skills/exploratory-charter) | `8757aab2f5e1834be351eeb497bb3e7cf6991e9d` | `plugins/qa-essentials/skills/exploratory-charter` | 2 |
| [rcptrkr/qa-skills](https://github.com/rcptrkr/qa-skills/tree/8757aab2f5e1834be351eeb497bb3e7cf6991e9d/plugins/qa-essentials/skills/bug-report-forensics) | `8757aab2f5e1834be351eeb497bb3e7cf6991e9d` | `plugins/qa-essentials/skills/bug-report-forensics` | 3 |
| [aiopshwang/verify-regression-tests](https://github.com/aiopshwang/verify-regression-tests/tree/a3f8992f55940e4b0f296163c592c7ce54d56e72/skills/verify-regression-tests) | `a3f8992f55940e4b0f296163c592c7ce54d56e72` | `skills/verify-regression-tests` | 4 |
| [inanna-malick/agent-skills](https://github.com/inanna-malick/agent-skills/tree/e148f75e91f240f6715d96e8994288c736eb4e8f/skills/proptest-praxis) | `e148f75e91f240f6715d96e8994288c736eb4e8f` | `skills/proptest-praxis` | 8 |

## Attribution and licenses

- Trail of Bits, property-based-testing, author Henrik Brodin: CC BY-SA 4.0. Imported material remains under that license, with attribution and metadata preserved.
- rcptrkr/qa-skills: MIT, Copyright (c) 2026 Recep Türker.
- aiopshwang/verify-regression-tests: MIT, Copyright (c) 2026 aiopshwang.
- inanna-malick/agent-skills: MIT, Copyright (c) 2026 Inanna Malick.
- AleksandrGarnov/qa_skill: MIT; its original copyright notice is preserved in qa-evidence/LICENSE.

## Adaptation from AleksandrGarnov/qa_skill

Source: https://github.com/AleksandrGarnov/qa_skill/tree/cdfd06129b2380f121f2f377b23b37c0902d4d14/skills/test-iteration/references

qa-evidence/SKILL.md condenses and modifies test-oracle.md, flaky-protocol.md and test-design-techniques.md. It retains independent expected results, meaningful case selection and honest intermittent-result classification, while removing plugin scripts, workflow step numbers, Jira assumptions, and unsupported staging/review gates. It is explicitly an adaptation, not an unchanged import or the full upstream QA workflow.

The original test-iteration, branch-review, Jira, interview, research, learning and autotest orchestration skills were excluded because they depend on plugin-root scripts, unavailable tools, staging or organization-specific workflows.

## Runtime limits

No parent-plugin hooks, workflows, commands, evaluation suites or custom agents are installed. References to optional sibling proptest skills and specialized Rust/Python/Go toolchains do not make them available. The Trail of Bits frontmatter effort value is preserved; actual SDK handling is runtime-dependent.

No browser, device, staging, property-testing library or tracker credentials are provisioned by this import. Sortie-specific task boundaries and tool gaps are addressed in instructions.md. In particular, deliberately known-bad regression controls must stay outside the checkpoint-published checkout.

Refresh from explicit revisions, verify source hashes again, and regenerate skills.ts and this notice when updating.
