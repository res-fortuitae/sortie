# Safe known-bad controls

A known-bad control temporarily restores one specific defect so a frozen test can
prove it detects that defect. The control is evidence, not a candidate change.

## Choose a faithful control

Prefer controls in this order:

1. An exact pre-fix decision reconstructed from trusted history or a reviewed bug
   patch.
2. A minimal semantic reversal at the identified decision point, such as the
   original boundary operator, missing state transition, or omitted interaction.
3. A controlled dependency response that reproduces the real defect without
   mocking the unit whose behavior the test claims to protect.

An arbitrary mutant can reveal general suite weakness, but it does not verify a
specific regression claim unless it reproduces the same trigger, decision, and
observable bad behavior. Do not count syntax errors, import failures, unrelated
exceptions, or process crashes as a killed defect.

An old revision is not automatically a valid control. If it differs in APIs,
fixtures, dependencies, or unrelated behavior, isolate or reverse-apply only the
causal hunk. Otherwise classify the experiment as inconclusive.

Before running the target test, confirm through a separate probe or trusted
incident observation that the control is both reachable with the chosen input and
non-equivalent to the candidate: it must independently produce the claimed bad
behavior. A source diff alone is insufficient.

## Protect the working tree

Inspect repository status and the target files before changing anything.

- Prefer an isolated temporary copy when practical. Use a detached worktree only
  when its committed files already represent the candidate, or after deliberately
  transferring the current candidate and frozen test bytes into it.
- Record source and test hashes before transfer and verify them inside the
  isolated location. A new worktree omits uncommitted edits by default; do not
  accidentally evaluate `HEAD` instead of the candidate under review.
- If the current test did not exist at the known-bad revision, apply the frozen
  test to the isolated known-bad code rather than judging an older suite.
- If an in-place control is the only proportionate option, require a clean target
  file, capture its exact pre-control bytes or patch, change only the identified
  decision, and restore it in a guaranteed cleanup path.
- Never use reset, checkout, clean, stash, or broad file replacement to erase the
  control when those operations could touch user work.
- Do not copy secret-bearing environment files, credentials, production data, or
  unrelated private artifacts into an evaluation fixture.

If the target overlaps uncommitted work and isolation cannot preserve it exactly,
do not mutate it. Report partial verification and ask before proceeding.

## Freeze the comparison

Keep these constant between candidate and known-bad runs:

- target test source;
- fixture and seed data;
- test selection command;
- dependency versions and environment;
- feature flags, clock, random seed, and relevant configuration;
- artifact identity when testing compiled or packaged output.

Record hashes when they materially help prove that the frozen test, fixture, and
loaded artifact stayed constant. Coverage can support branch reachability, but it
cannot show that the assertion distinguishes the defect.

Change only the production cause under examination. When a test must be improved,
finish that edit first, freeze it, then repeat both sides of the comparison.

## Limit side effects

Use the narrowest test target and safe local resources. Do not invoke production
services, send messages, publish artifacts, migrate shared data, spend money, or
change external accounts merely to verify a regression test. A request to audit a
test does not grant those permissions.

For tests that inherently require a database, queue, browser, device, or service,
use the project's existing isolated test boundary. If only a live system can
produce the observation, stop and explain what additional authorization and
cleanup would be required.

## Prove restoration

After the known-bad run:

1. Restore the candidate bytes or discard only the isolated environment.
2. Compare repository status and relevant file hashes or diffs with the captured
   baseline.
3. Rerun the same target command and obtain the restored green result.
4. Remove debug output, temporary patches, environment overrides, and generated
   artifacts created solely for the control.
5. Confirm unrelated pre-existing changes remain unchanged.

If restoration cannot be demonstrated, the test result is contaminated and the
task is not complete.
