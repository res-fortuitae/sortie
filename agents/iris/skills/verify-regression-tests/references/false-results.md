# False-green and false-red patterns

Use this reference when a target test survives a known-bad control or fails for a
reason that may not be the intended defect.

## Classify before repairing

Use these diagnostic states beneath the final verdict:

- `INVALID_BASELINE`: the candidate run did not establish an executable target.
- `INVALID_BAD_CONTROL`: the control was unreachable, equivalent, or reproduced
  another failure instead of the claimed defect.
- `TARGET_NOT_EXECUTED`: the intended test or parameter case was not run.
- `FALSE_GREEN`: a valid, reached defect was present but the target test passed.
- `WRONG_RED`: the command failed outside the intended witness.
- `UNSTABLE`: identical variants produced mixed outcomes.
- `VERIFIED`: candidate green, valid known-bad red at the intended witness, and
  restored candidate green.

Only `FALSE_GREEN` demonstrates a weak oracle directly. Invalid controls,
unexecuted tests, wrong artifacts, and unstable runs are inconclusive until their
own evidence problems are fixed.

## False green: the defect is present but the test passes

### Test never provided a signal

- The test was filtered out, skipped, conditionally disabled, or never discovered.
- An asynchronous assertion was not awaited.
- A retry, exception handler, or helper swallowed the first failure.
- The command exercised a stale build, cache, generated file, or different test
  target.

Verify test identity, count, runner output, awaited completion, and artifact
provenance before editing assertions.

When an identical implementation sometimes passes and sometimes fails, report
only that no stability was established across the observed runs. Do not infer
determinism from a small number of successes; route actual flaky-test diagnosis
outside this skill.

### Intended path was bypassed

- Fixture data triggered an early success, fallback, default, cache, or no-op.
- A mock replaced the unit or decision that the test claims to protect.
- Feature flags, identity, time, or environment values selected another branch.
- Setup produced no records, so an assertion on an empty result passed vacuously.

Make non-target preconditions explicit. Add a stable witness of the real public
effect or, when necessary, a narrow interaction assertion at the boundary.

### Assertion could not distinguish the defect

- It checked only non-null, truthiness, collection length, or a generic failure.
- It accepted both the bad and expected state.
- It derived expected output with the same production helper or algorithm.
- A snapshot was updated from the candidate without reviewing the changed meaning.

Assert the smallest contract-level difference between bad and expected behavior.
Use independent expected values and a nearby case that should remain allowed.

## False red: the command fails, but not because of the defect

### Another detector won first

The fixture violates several rules and an earlier validator rejects it before the
target decision. Disabling the target rule still leaves the command red.

Make every other constraint valid, then vary only the target boundary. Prefer
stable error codes or structured outcomes over a broad exception type when those
codes are part of the contract.

### Harness or environment failed

Compilation, imports, dependency startup, permissions, timeouts, network access,
or fixture loading failed before the assertion. Repair or isolate the harness;
do not report the regression as detected.

Some runners label an unexpected exception as `ERROR` rather than `FAIL`. The
label does not make the result unrelated by itself. Count it as decisive only
when exception identity is the regression contract, the test reached the target
assertion context after setup, the known-bad control independently reproduced
that exception, and the candidate satisfies the expected typed result. An
exception before that boundary is still harness failure or wrong RED.

### The control introduced a different bug

An over-broad mutation causes a crash, invalid state, or unrelated output. Replace
it with the smallest semantic control that reproduces the original bad behavior.

If the mutation is equivalent for the selected input or never reaches the
changed decision, classify it as `INVALID_BAD_CONTROL`, not false green.

### The assertion is coupled to implementation noise

Call counts, private method names, ordering, timestamps, formatting, or full
snapshots may change even when the public contract is correct. Keep such
assertions only when the implementation detail is itself the required contract.

## Interference check

When several guards can reject the same fixture, use a small matrix:

```text
target defect present, other conditions valid -> target test must fail
target defect absent, other conditions valid  -> target test must pass
target defect disabled, alternate defect only -> target test must not be credited
```

The goal is not to make all invalid inputs pass. It is to show that this test's
verdict changes because of the named defect rather than an alternate detector.

## Strong evidence patterns

Prefer observations such as:

- exact domain state or return value at the public boundary;
- a stable error code or typed result that identifies the rejected rule;
- a durable state transition before and after the action;
- a required side effect with a meaningful payload and ownership scope;
- paired allowed and rejected cases around one boundary;
- a recorded branch or interaction only when no public result can isolate the
  path, kept narrow enough to survive ordinary refactoring.

No single assertion style is universally correct. The decisive question is
whether the frozen test changes verdict when only the claimed production defect
changes.
