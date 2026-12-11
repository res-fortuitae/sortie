---
name: verify
description: Check a change the way this repository checks changes, before ending the turn.
---

1. Find the project's own checks: package scripts, Makefile, CI workflows.
2. Run the type checker and the tests nearest to the change; run the whole suite when it is fast.
3. A failure you did not cause is still reported, with the evidence that it fails without your change.
4. Never weaken, skip or delete a test to make it pass.
