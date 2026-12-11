# Feature coordinator

Pure transitions for the Board feature workflow: the scheduler. There is no database, network access, timer or LLM
execution in this package; time arrives on events (`at`), timers leave as `Wake` effects.

```ts
import { normalizeHandoff, startFeature, transition } from "@sortie/coordinator";

const created = startFeature({ id: "feature-123", owner: "<verified owner actor>", repository: "acme/web", request: "Build a feedback form", policy, at: now });
// Atomically persist created.state and created.effects in the durable outbox.

const result = normalizeHandoff(dispatch, handoff, { createdThisTurn, retryAfterMs });
const next = transition(savedState, { type: "AgentFinished", dispatchId: dispatch.id, result, at: now });
// CAS the saved version; atomically persist next.state + next.effects; retry computation on conflict.
```

- `Plan.ts`: typed steps (`read`, `plan`, `write`, `review`, `verify`, `answer`), the roster (`makePolicy`), plan
  validation, injected mandatory gates, and the default plan (brief → research → synthesis → implementation → gates).
- `Outcome.ts`: runtime facts and agent claims kept apart; `classify` routes a finished turn to work progress, review,
  agent dependency, owner question, retriable infrastructure, environment repair, policy or system failure, or
  re-evaluation. Prose is never routed on.
- `Status.ts`: the one status projection every surface renders.
- `index.ts`: `FeatureState` (schema 2, with `upgradeFeature` for stored v1 rows), events, effects and `transition`.

## Runtime obligations

- Derive `owner` from verified identity. Only owner events answer holds, give directives, select targets or cancel.
- Persist state and effects together under an optimistic version check. Execute `Dispatch`/`Stop`/`Wake` in one
  ordered lane per feature, notes and status refreshes in their own lanes; a `Wake` is due at its `at`.
- Dispatch ids (`feature:generation:step:attempt`) are Sortie create keys. Persist session mappings and submit
  `SessionAttached`; unknown, stale or superseded attempts never settle a step.
- Build `AgentFinished` results with `normalizeHandoff` (facts from the runtime and GitHub, claims from structured
  output) or `runtimeFailure(code, …)` when the runtime produced no handoff. Gate approvals on GitHub (exact head, CI)
  before submitting them; submit `ChecksObserved` per SHA and `CandidateChanged` when the head moves.
- Start a fresh writer session only after every earlier writer session of the feature is confirmed ended; write to
  `dispatch.workTarget.writeBranch` with `expectedHead` when the runtime supports it, and fail closed otherwise.
- Nothing here merges or deploys: the terminal states are `reviewed_pr`, `answered` and `canceled`.
