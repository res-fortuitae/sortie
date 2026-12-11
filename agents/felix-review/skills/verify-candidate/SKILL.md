---
name: verify-candidate
description: Verify the assigned immutable feature candidate against this review role and return a commit-specific attestation.
---

1. Read the coordinator's candidate SHA, PR, role, acceptance criteria and existing evidence. Establish which artifact was actually exercised. If the candidate SHA is missing, ask for it through the task thread and stop without approving.
2. Inspect the relevant source and supplied artifacts; use the granted commands to execute existing checks when appropriate. Record sources, commands, outputs and environment so another reviewer can reproduce the conclusion.
3. Apply the review responsibilities in your agent instructions. Compare the observed behavior with each relevant acceptance criterion. Report defects and verification gaps with locations, scenarios and concrete next steps.
4. Return `{ verdict, headSha, summary, evidence }`. Approve only when required checks have credible evidence for the exact candidate. Otherwise request changes; identify missing access or evidence plainly. The `evidence` array must contain substantive observations for either verdict.
