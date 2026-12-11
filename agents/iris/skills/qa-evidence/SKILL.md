---
name: qa-evidence
description: Establish independent test oracles, select defensible input and state coverage, and classify intermittent QA results. Use when designing behavioral checks or deciding whether observed results support an acceptance criterion.
license: MIT
---

# QA evidence

Adapted for Sortie from AleksandrGarnov/qa_skill's test-oracle.md, flaky-protocol.md, and test-design-techniques.md at cdfd06129b2380f121f2f377b23b37c0902d4d14. This is a modified, condensed method; it does not install that plugin's scripts, Jira integration, staging workflow, or review gates. See LICENSE and the agent's UPSTREAM-SKILLS.md.

## Establish the oracle before execution

For each behavioral claim, record the expected result and where it comes from independently of the implementation under test. Use a requirement or formula, a bounded hand calculation, an invariant, a genuinely independent trusted implementation, or an approved known-correct historical result.

Copying the implementation's output into the expected value does not establish correctness. If an exact answer cannot be computed, choose a justified property or metamorphic relation: conservation, bounds, idempotence, ordering, or an appropriate round trip. State its assumptions; not every operation is idempotent or reversible. If no authoritative expectation or defensible relation exists, mark the criterion Inconclusive and name the missing product decision.

## Choose coverage from the change

Use only the techniques needed for the affected behavior:

| Shape | Technique | Evidence to retain |
| --- | --- | --- |
| Input domains | Equivalence classes | Representative valid and invalid classes |
| Ordered limits | Boundary analysis | At, just inside, and just outside the applicable bounds |
| Conditional business rules | Decision table | Feasible combinations, expected outcomes, and reasons for exclusions |
| Stateful behavior | State transitions | States, guards, valid transitions, and relevant invalid events |
| User journeys | Scenarios | Main, alternative, and exception paths |
| Many interacting settings | Pairwise or higher-strength combinations | Constraints, generated cases or seed, and what interaction strength was covered |
| Known failure patterns | Error guessing | Concrete cases tied to prior defects or plausible mistakes |

Combine techniques where useful. Pairwise coverage does not establish all-combination correctness. Visiting every state does not prove every transition. Sequential duplicate requests do not establish concurrency safety. State coverage as executed cases against the selected space, and list untested portions.

## Classify unexpected results

Keep the build, inputs, environment, command, and decisive output with the observation. Distinguish an in-scope regression, a known pre-existing failure, an environment failure, and an unreliable check. Compare the base in an isolated copy where needed; do not switch the session branch or erase current work.

If the same check flips on an unchanged build, retain both outcomes and label it Flaky or Inconclusive. One passing retry does not erase the failure. Use at most one or two additional runs to characterize it unless the task authorizes a broader investigation. A demonstrated wrong product state is a failure even if timing makes reproduction intermittent; investigate races rather than dismissing them as flaky tests.

Keep critical-path uncertainty visible. Do not quarantine, skip, delete, or weaken a standing test merely to produce a passing run. If quarantine is requested, preserve execution and visibility and record an owner and expiry.

## Report

For each criterion, return: claim, oracle and source, concrete inputs or sequence, command or procedure, expected result, observation, verdict, and coverage limit. Use Verified, Not verified, or Inconclusive; preserve explicit failures and flaky outcomes within that record. Report only checks actually executed. A second model's agreement is corroboration, not runtime evidence.
