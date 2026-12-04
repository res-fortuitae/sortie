---
name: review-diff
description: Work through a branch diff systematically and prove each finding.
---

1. Read the commit messages and the full diff against the merge base.
2. For each changed function, read its callers and its tests.
3. Before reporting a finding, trace the input that triggers it through the code. If you cannot, drop it.
4. Check what the diff does not contain: call sites not updated, dead code left behind, documentation that is now wrong.
