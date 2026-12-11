/**
 * Pure, durable feature coordination: the scheduler. Persist state and effects atomically before executing effects.
 *
 * A feature runs a validated plan (see `Plan.ts`): typed steps executed by deployed agents. Each finished turn is
 * classified from runtime facts and the agent's typed claim (`Outcome.ts`) and routed: unfinished work continues,
 * agent requests schedule other agents, a candidate enters the review loop, transient runtime failures are retried on
 * a durable timer, and only a genuine owner question or an owner-scoped policy rule waits on the owner. System
 * failures are held for an operator with evidence, never phrased as owner questions.
 */
import {
  type AgentClaim, type AgentRequest, classify, type EnvironmentProblem, fingerprint, FRESH_SESSION_CODES, isKnownRetriable, RECLASSIFIED_CODES, type Json, type ModelObservation,
  type Outcome, type OwnerQuestion, parseClaim, type PublicationCheck, type Responsibility, responsibilityOf, type RuntimeFacts,
} from "./Outcome.ts";
import {
  ancestors, briefStep, defaultPlan, definitionOf, type FeaturePolicy, FIXED_REVIEW_GATES, GATE_PREFIX, fromLegacyTasks, makePolicy, type Phase,
  type PlanRejection, proposalOf, type StepKind, type StepSpec, validatePlan,
} from "./Plan.ts";

export * from "./Outcome.ts";
export * from "./Plan.ts";
export * from "./Status.ts";

/** A logical agent name on the feature's roster. */
export type Agent = string;
/** Display phase; kept under its original name for storage and channel compatibility. */
export type Stage = Phase;

export interface TaskResult {
  /** Display status. Routing reads `claim` and `facts`, not this. */
  readonly status: "done" | "blocked" | "partial" | "approve" | "changes_requested" | "answered";
  /** The agent's own narrative (or the runtime's error), never overwritten by publication facts. */
  readonly summary: string;
  readonly evidence?: readonly string[];
  /** A runner-observed pushed SHA (writes) or the attested inspected SHA (verdicts). */
  readonly headSha?: string;
  readonly pullRequestUrl?: string;
  readonly blockers?: readonly string[];
  readonly structured?: Json;
  /** v2: the typed claim parsed from the structured result. */
  readonly claim?: AgentClaim;
  /** v2: what the runtime observed. */
  readonly facts?: RuntimeFacts;
  readonly testsRun?: readonly string[];
}

export interface Candidate {
  readonly headSha: string;
  readonly pullRequestUrl: string;
}

/**
 * Where a feature's writers publish. One target per feature: every writer attempt continues the same branch and pull
 * request. `writeBranch` null means the runtime names it (legacy) and the first push records it.
 */
export interface WorkTarget {
  readonly repository: string;
  readonly baseBranch: string | null;
  readonly writeBranch: string | null;
  readonly pullRequestUrl: string | null;
  /** The last head this feature verified or published: the compare-and-swap base for the next push. */
  readonly headSha: string | null;
  readonly mode: "new" | "existing";
  readonly authorizedBy: "feature" | "owner";
}

/** What the next attempt of a step must be told, as data. */
export type StepInput =
  | { readonly type: "repair"; readonly sha: string; readonly findings: readonly string[]; readonly checks: readonly string[] }
  | { readonly type: "continue"; readonly remaining: readonly string[] }
  | { readonly type: "answer"; readonly question: string; readonly text: string }
  | { readonly type: "environment"; readonly problem: EnvironmentProblem }
  | { readonly type: "reask"; readonly detail: string }
  | { readonly type: "dependencies"; readonly results: readonly { readonly step: string; readonly agent: string; readonly kind: StepKind; readonly summary: string; readonly verdict: string | null; readonly findings: readonly string[] }[] }
  | { readonly type: "directive"; readonly version: number; readonly text: string }
  | { readonly type: "plan_rejected"; readonly rejections: readonly PlanRejection[] }
  | { readonly type: "review_rerun"; readonly detail: string };

export interface Dispatch {
  readonly id: string;
  readonly agent: Agent;
  readonly stage: Stage;
  readonly featureId: string;
  readonly generation: number;
  readonly repository: string;
  readonly request: string;
  readonly specRevision: string;
  readonly candidate: Candidate | null;
  readonly context: readonly { readonly agent: Agent; readonly stage: Stage; readonly result: TaskResult }[];
  // v2 (absent on dispatches created before the scheduler)
  readonly stepId?: string;
  readonly kind?: StepKind;
  readonly attempt?: number;
  readonly revision?: number;
  readonly scope?: string;
  /** The deployed Sortie definition that must run this step. */
  readonly definition?: string;
  readonly coverage?: readonly string[];
  readonly input?: StepInput | null;
  readonly workTarget?: WorkTarget | null;
  /** Continue this session (a follow-up message) rather than start a new one; null: a fresh session. */
  readonly resumeSessionId?: string | null;
  readonly directiveVersion?: number;
  /** The plan version the step belongs to (what a lead's revision must be `basedOn`). */
  readonly planVersion?: number;
}

export interface Task {
  readonly dispatch: Dispatch;
  readonly status: "pending" | "running" | "completed" | "stopped";
  readonly sessionId: string | null;
  readonly result: TaskResult | null;
}

/** Marks a re-evaluation hold that waits only because automatic re-evaluation is off. */
const REEVALUATION_OFF = "legacy re-evaluation is off";

export interface Hold {
  /** `owner`: a genuine owner decision. `operator`: Sortie failed and needs fixing. `system`: awaiting automatic re-evaluation. */
  readonly responsibility: "owner" | "operator" | "system";
  readonly kind: string;
  readonly reason: string;
  readonly question: OwnerQuestion | null;
  readonly evidence: readonly string[];
  readonly at: number;
}

export interface StepCounters {
  infra: number;
  environment: number;
  reevaluations: number;
  continuations: number;
  noProgress: number;
  repairs: number;
  reviewReruns: number;
  planRejections: number;
  /** Consecutive turns that failed Claude authentication (absent on older rows: none). */
  credentials?: number;
}

export type StepStatus = "waiting" | "running" | "parked" | "retry_wait" | "held" | "done" | "canceled";

export interface StepState {
  spec: StepSpec;
  status: StepStatus;
  /** Attempts started; the current attempt's number. */
  attempt: number;
  dispatchId: string | null;
  /** The last session of this step, for resuming. */
  sessionId: string | null;
  retryAt: number | null;
  retryCode: string | null;
  hold: Hold | null;
  /** Boat's hourly VM start limit: the running step's session starts on its own at this time (absent: not waiting). */
  waitingUntil?: number | null;
  /** Bumped when a replan changes the step's scope: results of older revisions cannot complete it. */
  revision: number;
  input: StepInput | null;
  /** A fresh session is required for the next attempt (environment repair, lost session). */
  fresh: boolean;
  counters: StepCounters;
  lastFingerprint: string | null;
  lastOutcome: Outcome["kind"] | null;
  responsibility: Responsibility | null;
  /** Write steps: the candidate under review and whether the writer said the work is complete. */
  sha: string | null;
  /**
   * Write steps: the last commit this step's own sessions pushed, as the runtime reported it, with its provenance.
   * Recorded whatever the turn's outcome (an environment problem after a push still published). Absent on rows from
   * before it was kept: then derived from the step's own results (`publishedIdentity`).
   */
  published?: Publication | null;
  complete: boolean;
  /** Review/verify steps: the SHA this step approved, if any. */
  approvedSha: string | null;
  /** Steps whose completion resumes this parked step. */
  awaiting: string[];
  findings: string[];
  models: ModelObservation | null;
  startedAt: number | null;
  endedAt: number | null;
}

/** A write step's own published artifact and where the observation came from. */
export interface Publication {
  readonly sha: string;
  readonly pullRequestUrl: string | null;
  readonly branch: string | null;
  /** The dispatch whose runtime facts reported the push. */
  readonly dispatchId: string;
  readonly sessionId: string | null;
}

export interface ChecksRecord {
  readonly state: "success" | "failure" | "pending" | "none";
  readonly failing: readonly string[];
  readonly pending: readonly string[];
  readonly at: number;
  /** The pull request's draft flag as GitHub reported it at this commit (absent: not observed). */
  readonly draft?: boolean;
}

export interface Directive {
  readonly version: number;
  readonly eventId: string;
  readonly text: string;
  readonly at: number;
  /** How it was applied: answered a hold, scheduled a replan, retried a held step, or recorded for later steps. */
  readonly applied: "answer" | "replan" | "retry" | "recorded";
}

export interface PlanState {
  version: number;
  replans: number;
  requests: number;
  order: string[];
  steps: Record<string, StepState>;
}

/** All fields are JSON values; storage adapters need no in-memory closures or timers. */
export interface FeatureState {
  readonly id: string;
  readonly owner: string;
  readonly repository: string;
  readonly request: string;
  readonly version: number;
  readonly generation: number;
  readonly specRevision: string;
  readonly status: "active" | "blocked" | "canceled" | "reviewed_pr" | "answered";
  /** Display only: the phase of the earliest unfinished step. */
  readonly stage: Stage;
  readonly repairRounds: number;
  readonly maxRepairRounds: number;
  readonly candidate: Candidate | null;
  /** The reason of the first hold, for display; null when nothing is held. */
  readonly blocker: string | null;
  readonly tasks: Readonly<Record<string, Task>>;
  readonly active: readonly string[];
  readonly ownerEvents: readonly string[];
  readonly replies: readonly string[];
  readonly schema: 2;
  readonly policy: FeaturePolicy;
  readonly plan: PlanState;
  readonly directives: readonly Directive[];
  readonly workTarget: WorkTarget;
  readonly checks: Readonly<Record<string, ChecksRecord>>;
  /** Operator-visible notes about platform decisions (plan fallbacks, dropped requests). */
  readonly notes: readonly string[];
}

export type Effect =
  | { readonly type: "Dispatch"; readonly dispatch: Dispatch }
  | { readonly type: "Stop"; readonly dispatchId: string; readonly sessionId: string | null }
  | { readonly type: "Note"; readonly id: string; readonly text: string }
  /** A durable timer: deliver `RetryDue` at `at` (epoch ms). */
  | { readonly type: "Wake"; readonly id: string; readonly stepId: string; readonly attempt: number; readonly at: number }
  /** Refresh the feature's pinned status on every surface. Coalesced by the executor. */
  | { readonly type: "Status"; readonly id: string };

export interface Transition {
  readonly state: FeatureState;
  readonly effects: readonly Effect[];
}

export type Event =
  | { readonly type: "SessionAttached"; readonly dispatchId: string; readonly sessionId: string }
  | { readonly type: "AgentFinished"; readonly dispatchId: string; readonly result: TaskResult; readonly at?: number }
  | { readonly type: "OwnerReply"; readonly actor: string; readonly eventId: string; readonly text: string; readonly at?: number }
  | { readonly type: "Cancel"; readonly actor: string; readonly eventId: string }
  /** Trusted runtime observation of the actual PR head, never an agent's unverified claim. */
  | { readonly type: "CandidateChanged"; readonly candidate: Candidate }
  /** Trusted observation of a PR published by a held implementation that recorded none. Restores the artifact only. */
  | { readonly type: "CandidateRecovered"; readonly candidate: Candidate }
  /** A durable timer fired. */
  | { readonly type: "RetryDue"; readonly stepId: string; readonly attempt: number; readonly at: number }
  /** Periodic reconciliation: dispatches retries whose timer is due (a backstop for a lost timer). */
  | { readonly type: "Tick"; readonly at: number; readonly reevaluateLegacy?: boolean }
  /** GitHub's checks for one SHA. */
  | { readonly type: "ChecksObserved"; readonly sha: string; readonly checks: ChecksRecord }
  /**
   * A write step held for "no progress" after a no-change turn that claimed completion: the runtime has since read the
   * session's checkout (`checkedOutSha`) and asked GitHub about the step's recorded pull request (`publication`). The
   * held turn is classified again with those facts; nothing else is trusted.
   */
  | { readonly type: "PublicationReconciled"; readonly stepId: string; readonly dispatchId: string; readonly checkedOutSha: string; readonly publication: PublicationCheck; readonly at?: number }
  /**
   * A step held for an operator by an earlier version for a runtime error that is now retried (`RECLASSIFIED_CODES`):
   * its latest result is classified again under the current rules, once.
   */
  | { readonly type: "HoldReclassified"; readonly stepId: string; readonly dispatchId: string; readonly at?: number }
  /** The dispatch's session waits for Boat's hourly VM start limit and starts on its own at `until`. */
  | { readonly type: "SessionWaiting"; readonly dispatchId: string; readonly until: number; readonly at?: number }
  /** The owner named an existing pull request to continue; the engine verified it with GitHub (open, same repository). */
  | { readonly type: "TargetSelected"; readonly actor: string; readonly eventId: string; readonly pullRequestUrl: string; readonly headSha: string; readonly branch: string; readonly baseBranch: string | null; readonly at?: number };

/** Only explicit owner selections change the write target; incidental links do not. */
export const selectedRepository = (text: string): string | null => {
  const match = text.trim().match(/^(?:repo(?:sitory)?\s*[:=]\s*|(?:please\s+)?(?:use|target|work (?:in|on))\s+|(?:(?:the\s+)?repo(?:sitory)?\s+is|it is|it['’]s|i['’]m talking about)\s+)?([a-z0-9_-]+\/[a-z0-9_][a-z0-9_.-]*)(?=$|[\s,;.!])/i);
  const repository = match?.[1]?.replace(/\.+$/, "");
  return repository && repository.split("/").every((part) => part !== "." && part !== "..") ? repository : null;
};

// ---- helpers ------------------------------------------------------------------------------------------------------

const SHA = /^[a-f0-9]{40,64}$/i;
const sameSha = (a: string | null, b: string | null) => a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
const clone = <A>(value: A): A => JSON.parse(JSON.stringify(value)) as A;
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const json = (value: unknown): Json | undefined => {
  try { return JSON.parse(JSON.stringify(value)) as Json; } catch { return undefined; }
};
const clipped = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 1)}…`;

export const validCandidate = (repository: string, candidate: Candidate): boolean => {
  const url = URL.parse(candidate.pullRequestUrl);
  return SHA.test(candidate.headSha) && url?.origin === "https://github.com"
    && url.username === "" && url.password === "" && url.search === "" && url.hash === ""
    && url.pathname.toLowerCase().startsWith(`/${repository.toLowerCase()}/pull/`)
    && /^\d+$/.test(url.pathname.split("/").at(-1) ?? "");
};

const emptyCounters = (): StepCounters => ({ infra: 0, environment: 0, reevaluations: 0, continuations: 0, noProgress: 0, repairs: 0, reviewReruns: 0, planRejections: 0 });

const newStep = (spec: StepSpec): StepState => ({
  spec, status: "waiting", attempt: 0, dispatchId: null, sessionId: null, retryAt: null, retryCode: null, hold: null,
  revision: 0, input: null, fresh: false, counters: emptyCounters(), lastFingerprint: null, lastOutcome: null,
  responsibility: null, sha: null, published: null, complete: false, approvedSha: null, awaiting: [], findings: [], models: null,
  startedAt: null, endedAt: null,
});

/** The feature's own write branch: every writer attempt of the feature publishes here. */
export const featureBranch = (featureId: string) => `agent/${featureId.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 80)}`;

/** Finished work: no message reopens or cancels it. */
export const isFinished = (state: Pick<FeatureState, "status">): boolean =>
  state.status === "canceled" || state.status === "answered" || state.status === "reviewed_pr";


// ---- the mutable draft of one transition --------------------------------------------------------------------------

interface Draft {
  s: { -readonly [K in keyof FeatureState]: FeatureState[K] } & { tasks: Record<string, Task>; plan: PlanState };
  effects: Effect[];
  at: number;
  notes: number;
  changed: boolean;
}

const draftOf = (state: FeatureState, at: number): Draft => {
  const d: Draft = { s: clone(state) as Draft["s"], effects: [], at, notes: 0, changed: false };
  dropFixedGates(d);
  return d;
};

/**
 * Board no longer adds fixed reviewers to every plan. Features planned before that keep the fixed reviewers that are
 * reviewing right now or have finished; every other one is dropped, so the plan's own steps decide.
 */
const dropFixedGates = (d: Draft) => {
  if (d.s.policy.version === 1) {
    d.s.policy = { ...d.s.policy, version: 2, gates: [] };
    d.changed = true;
  }
  if (d.s.policy.gates.length > 0) return;
  // Without configured fixed reviewers, a leftover one is dropped unless it is reviewing right now or has finished.
  const unstarted = d.s.plan.order.filter((id) => {
    const step = d.s.plan.steps[id];
    return step !== undefined && step.spec.mandatory && step.spec.id.startsWith(GATE_PREFIX) && step.status !== "running" && step.status !== "done";
  });
  if (unstarted.length === 0) return;
  const gone = new Set(unstarted);
  for (const id of unstarted) delete d.s.plan.steps[id];
  d.s.plan.order = d.s.plan.order.filter((id) => !gone.has(id));
  for (const step of Object.values(d.s.plan.steps)) {
    if (step.spec.dependsOn.some((dep) => gone.has(dep))) step.spec = { ...step.spec, dependsOn: step.spec.dependsOn.filter((dep) => !gone.has(dep)) };
  }
  d.changed = true;
};

const note = (d: Draft, text: string) => {
  d.effects.push({ type: "Note", id: `${d.s.id}:note:${d.s.version + 1}${d.notes === 0 ? "" : `:${d.notes}`}`, text });
  d.notes++;
};

const steps = (d: Draft) => d.s.plan.order.map((id) => d.s.plan.steps[id]!).filter((step) => step !== undefined);
const stepOf = (d: Draft, id: string): StepState | undefined => Object.hasOwn(d.s.plan.steps, id) ? d.s.plan.steps[id] : undefined;

const stopTask = (d: Draft, dispatchId: string | null) => {
  if (dispatchId === null || !Object.hasOwn(d.s.tasks, dispatchId)) return;
  const task = d.s.tasks[dispatchId]!;
  if (task.status === "pending" || task.status === "running") {
    d.s.tasks[dispatchId] = { ...task, status: "stopped" };
    // Even pending dispatches may have started before their HTTP response was persisted.
    d.effects.push({ type: "Stop", dispatchId, sessionId: task.sessionId });
  }
  d.s.active = d.s.active.filter((id) => id !== dispatchId);
};

/** Fence the step's current attempt: its session is stopped and its late results are ignored. */
const fence = (d: Draft, step: StepState) => {
  stopTask(d, step.dispatchId);
  step.dispatchId = null;
};

/** The write step a review/verify step gates. */
const targetOf = (d: Draft, step: StepState): StepState | undefined => step.spec.target === null ? undefined : stepOf(d, step.spec.target);

/** Review/verify steps that gate `write`. */
const gatesOf = (d: Draft, write: StepState) => steps(d).filter((step) => step.spec.target === write.spec.id && step.status !== "canceled");

/** Gates that apply to the write's current round: requested (interim) reviews always; plan and mandatory gates once complete. */
const roundGates = (d: Draft, write: StepState) => gatesOf(d, write).filter((gate) => write.complete || gate.spec.requested);

const isDone = (d: Draft, id: string): boolean => {
  const step = stepOf(d, id);
  return step === undefined || step.status === "done" || step.status === "canceled";
};

/** Whether `step` may start now. */
const ready = (d: Draft, step: StepState): boolean => {
  if (step.status !== "waiting") return false;
  const target = targetOf(d, step);
  if (target !== undefined) {
    // A gate runs on a pinned candidate, while its write is in review, in the round it belongs to.
    if (target.status !== "parked" && target.status !== "done") return false;
    if (target.sha === null || sameSha(step.approvedSha, target.sha)) return false;
    if (!target.complete && !step.spec.requested) return false;
    // The final product gates review the finished plan, not an intermediate write the lead's later steps build on.
    if (step.spec.mandatory && followUps(d).some((other) => other.status !== "done")) return false;
    return step.spec.dependsOn.every((dep) => dep === target.spec.id || isDone(d, dep));
  }
  return step.spec.dependsOn.every((dep) => isDone(d, dep));
};

/** The step's latest result, whichever attempt produced it. */
const lastResult = (d: Pick<Draft, "s">, step: StepState): TaskResult | null => {
  const own = step.dispatchId === null ? undefined : d.s.tasks[step.dispatchId];
  if (own?.result) return own.result;
  return Object.values(d.s.tasks).filter((item) => item.dispatch.stepId === step.spec.id && item.result !== null)
    .sort((a, b) => (a.dispatch.attempt ?? 0) - (b.dispatch.attempt ?? 0)).at(-1)?.result ?? null;
};

const contextOf = (d: Draft) => steps(d)
  .filter((step) => step.status === "done")
  .flatMap((step) => {
    const last = lastResult(d, step);
    return last === null ? [] : [{ agent: step.spec.agent, stage: step.spec.phase, result: last }];
  });

const delayFor = (d: Draft, step: StepState, code: string, retryAfterMs: number | null): number => {
  const bounds = d.s.policy.bounds;
  const base = code === "no_capacity" || code.startsWith("provision") ? bounds.retryBaseMs * 2 : bounds.retryBaseMs;
  const backoff = Math.min(bounds.retryMaxMs, base * 2 ** Math.max(0, step.counters.infra - 1));
  const jitter = parseInt(fingerprint([d.s.id, step.spec.id, String(step.attempt)]), 16) % Math.max(1, Math.floor(backoff / 5));
  return Math.min(bounds.retryMaxMs, Math.max(retryAfterMs ?? 0, backoff + jitter));
};

/** Start the next attempt of a ready step. */
const start = (d: Draft, step: StepState) => {
  const write = step.spec.kind === "write";
  const target = targetOf(d, step);
  step.attempt += 1;
  step.status = "running";
  step.retryAt = null;
  step.retryCode = null;
  step.hold = null;
  step.responsibility = "agent";
  step.startedAt = d.at;
  step.endedAt = null;
  const id = `${encodeURIComponent(d.s.id)}:${d.s.generation}:${step.spec.id}:${step.attempt}`;
  const candidate = target !== undefined && target.sha !== null
    ? { headSha: target.sha, pullRequestUrl: d.s.workTarget.pullRequestUrl ?? d.s.candidate?.pullRequestUrl ?? "" }
    : d.s.candidate;
  // Resuming keeps the agent's own context: every input but an environment repair (which needs a fresh VM).
  // A writer continues its own session (same branch) unless a fresh one is required; others resume only to be told something.
  const resume = step.sessionId !== null && !step.fresh
    && (write || (step.input !== null && step.input.type !== "environment" && step.input.type !== "review_rerun"));
  const dispatch: Dispatch = {
    id, agent: step.spec.agent, stage: step.spec.phase, featureId: d.s.id, generation: d.s.generation,
    repository: d.s.repository, request: [d.s.request, ...d.s.replies].join("\n\nOwner follow-up:\n"),
    specRevision: d.s.specRevision, candidate: candidate !== null && candidate.pullRequestUrl !== "" ? candidate : null,
    context: contextOf(d).slice(-12),
    stepId: step.spec.id, kind: step.spec.kind, attempt: step.attempt, revision: step.revision, scope: step.spec.scope,
    definition: step.spec.definition, coverage: step.spec.coverage, input: step.input,
    workTarget: write ? d.s.workTarget : null, resumeSessionId: resume ? step.sessionId : null,
    directiveVersion: d.s.directives.at(-1)?.version ?? 0,
    planVersion: d.s.plan.version,
  };
  step.dispatchId = id;
  step.fresh = false;
  d.s.tasks[id] = { dispatch, status: "pending", sessionId: null, result: null };
  d.s.active = [...d.s.active.filter((item) => item !== id), id];
  d.effects.push({ type: "Dispatch", dispatch });
  d.changed = true;
};

const hold = (d: Draft, step: StepState, value: Omit<Hold, "at">) => {
  fence(d, step);
  step.status = "held";
  step.hold = { ...value, at: d.at };
  step.responsibility = value.responsibility === "system" ? "system" : value.responsibility;
  step.endedAt = d.at;
  d.changed = true;
  const published = step.spec.kind === "write" && d.s.candidate !== null
    ? `\nDraft PR: ${d.s.candidate.pullRequestUrl} (pushed commit ${d.s.candidate.headSha}); it is not reviewed or approved.` : "";
  note(d, value.responsibility === "owner"
    ? `Waiting on you (${step.spec.agent}, ${step.spec.id}): ${value.question === null ? value.reason : `${value.question.question}${value.question.options.length > 0 ? `\nOptions: ${value.question.options.join(" / ")}` : ""}${value.question.defaultOption === null ? "" : ` (default: ${value.question.defaultOption})`}`}${published}`
    : value.responsibility === "operator"
      ? `Sortie failed: ${value.kind} (${step.spec.agent}, ${step.spec.id}). ${value.reason}${value.evidence.length > 0 ? `\nEvidence:\n${value.evidence.slice(0, 8).map((item) => `- ${clipped(item, 400)}`).join("\n")}` : ""}\nThis is a platform problem, not a question for you; reply here only if you want Board to try again.`
      : `Board is re-evaluating ${step.spec.id}: ${value.reason}`) ;
};

/** The work an agent reported as left, for the owner. */
const leftOver = (remaining: readonly string[]) =>
  remaining.length === 0 ? "" : `\nLeft for you:\n${remaining.slice(0, 12).map((item) => `- ${clipped(item, 300)}`).join("\n")}`;

/** "21:26 UTC". */
const utcTime = (at: number) => `${new Date(at).toISOString().slice(11, 16)} UTC`;

/** The one thing said about Boat's hourly VM start limit: it is reached, and when the step starts on its own. */
const startLimitNote = (step: StepState, until: number) =>
  `Boat's hourly VM start limit is reached. ${step.spec.agent} (${step.spec.id}) starts automatically at ${utcTime(until)}.`;

/** Boat had no VM to start: not an error of the step, so it waits for the next start window and is not counted. */
const waitForCapacity = (d: Draft, step: StepState, retryAfterMs: number | null) => {
  fence(d, step);
  const hour = 3_600_000;
  const until = retryAfterMs !== null && retryAfterMs > 0 ? d.at + retryAfterMs : Math.ceil((d.at + 1) / hour) * hour + 30_000;
  step.status = "retry_wait";
  step.retryAt = until;
  step.retryCode = "no_capacity";
  step.responsibility = "system";
  step.endedAt = d.at;
  d.effects.push({ type: "Wake", id: `${d.s.id}:${step.spec.id}:${step.attempt}:${d.at}`, stepId: step.spec.id, attempt: step.attempt, at: until });
  d.changed = true;
  if (step.waitingUntil !== until) note(d, startLimitNote(step, until));
  step.waitingUntil = until;
};

const retry = (d: Draft, step: StepState, code: string, retryAfterMs: number | null) => {
  if (code === "no_capacity") return waitForCapacity(d, step, retryAfterMs);
  step.counters.infra += 1;
  fence(d, step);
  const delay = delayFor(d, step, code, retryAfterMs);
  step.status = "retry_wait";
  step.retryAt = d.at + delay;
  step.retryCode = code;
  step.responsibility = "system";
  step.endedAt = d.at;
  // A lost or replaced runtime cannot be resumed: the next attempt starts a fresh session on the same target.
  // An unknown error, or a known one that came back, also starts a fresh session (a new VM): never the same one again.
  if (FRESH_SESSION_CODES.has(code) || !isKnownRetriable(code) || step.counters.infra > 1) step.fresh = true;
  // The time keeps the timer unique when one attempt is retried again (an earlier hold reclassified).
  d.effects.push({ type: "Wake", id: `${d.s.id}:${step.spec.id}:${step.attempt}:${d.at}`, stepId: step.spec.id, attempt: step.attempt, at: step.retryAt });
  d.changed = true;
  note(d, `${step.spec.agent} (${step.spec.id}) hit a runtime problem (${code}). Retrying automatically at ${new Date(step.retryAt).toISOString()} with the same agent and model${step.fresh ? " on a fresh session" : ""} (attempt ${step.attempt + 1}).`);
};

/** Wait for the step's next attempt with `input`; resuming its own session unless `fresh`. */
const again = (d: Draft, step: StepState, input: StepInput, fresh = false) => {
  fence(d, step);
  step.status = "waiting";
  step.input = input;
  step.fresh = fresh;
  step.hold = null;
  step.endedAt = d.at;
  d.changed = true;
};

const setCandidate = (d: Draft, sha: string, pr: string | null) => {
  d.s.workTarget = { ...d.s.workTarget, headSha: sha, ...(pr === null ? {} : { pullRequestUrl: pr }) };
  const url = pr ?? d.s.workTarget.pullRequestUrl;
  if (url !== null && validCandidate(d.s.repository, { headSha: sha, pullRequestUrl: url })) d.s.candidate = { headSha: sha, pullRequestUrl: url };
};

/** A write step published `sha` for review: reset the gates of the previous candidate. */
const enterReview = (d: Draft, write: StepState, sha: string, complete: boolean) => {
  const moved = !sameSha(write.sha, sha);
  write.sha = sha;
  write.complete = complete;
  for (const gate of gatesOf(d, write)) {
    if (moved || (gate.status === "running" && !sameSha(gate.approvedSha, sha))) {
      if (gate.status === "running" || gate.status === "retry_wait" || gate.status === "held" || gate.status === "parked") fence(d, gate);
      if (gate.status !== "waiting") { gate.status = "waiting"; gate.hold = null; gate.retryAt = null; }
      if (moved) { gate.approvedSha = null; gate.findings = []; gate.counters.reviewReruns = 0; gate.input = null; }
    }
  }
  write.status = roundGates(d, write).length === 0 ? "done" : "parked";
  if (write.status === "done") write.endedAt = d.at;
  d.changed = true;
};

/**
 * The artifact a write step stands behind when a turn pushed nothing: the head it is recorded at (`sha`: its own push,
 * a head it continued from after the branch moved, or an owner-selected target) and the feature's single pull request
 * on that branch. The step's own pushes come from runtime facts only (its `published` record, or for older rows its
 * own results); another step's artifact is never borrowed. Null: the step has published nothing.
 */
export const publishedIdentity = (
  state: Pick<FeatureState, "tasks" | "generation" | "workTarget" | "candidate" | "plan">,
  stepId: string,
): { readonly sha: string; readonly pullRequestUrl: string | null; readonly branch: string | null; readonly own: Publication | null } | null => {
  const step = Object.hasOwn(state.plan.steps, stepId) ? state.plan.steps[stepId] : undefined;
  if (step === undefined || step.spec.kind !== "write") return null;
  const own = step.published ?? ownPublication(state, stepId);
  const sha = step.sha ?? own?.sha ?? null;
  if (sha === null) return null;
  const ownPr = own !== null && sameSha(own.sha, sha) ? own.pullRequestUrl : null;
  return {
    sha, own, branch: own?.branch ?? state.workTarget.writeBranch,
    pullRequestUrl: ownPr ?? state.workTarget.pullRequestUrl ?? state.candidate?.pullRequestUrl ?? own?.pullRequestUrl ?? null,
  };
};

/** The task of a step's latest attempt (kept after the step is fenced), if it ran. */
export const latestAttempt = (state: Pick<FeatureState, "tasks" | "generation" | "plan">, stepId: string): { readonly dispatchId: string; readonly task: Task } | null => {
  const step = Object.hasOwn(state.plan.steps, stepId) ? state.plan.steps[stepId] : undefined;
  if (step === undefined) return null;
  const found = Object.entries(state.tasks).find(([, task]) => task.dispatch.stepId === stepId && task.dispatch.attempt === step.attempt && task.dispatch.generation === state.generation);
  return found === undefined ? null : { dispatchId: found[0], task: found[1] };
};

/** The latest push this step's own sessions reported (current generation), from the stored runtime facts. */
const ownPublication = (state: Pick<FeatureState, "tasks" | "generation">, stepId: string): Publication | null => {
  const pushed = Object.entries(state.tasks)
    .filter(([, task]) => task.dispatch.stepId === stepId && task.dispatch.generation === state.generation && typeof task.result?.facts?.pushedSha === "string" && SHA.test(task.result.facts.pushedSha))
    .sort(([, a], [, b]) => (a.dispatch.attempt ?? 0) - (b.dispatch.attempt ?? 0)).at(-1);
  if (pushed === undefined) return null;
  const [dispatchId, task] = pushed;
  const facts = task.result!.facts!;
  return { sha: facts.pushedSha!.toLowerCase(), pullRequestUrl: facts.pullRequest?.url ?? null, branch: facts.branch, dispatchId, sessionId: task.sessionId };
};

/**
 * Work the lead planned to happen after a write that is neither a review of it nor requested by an agent: a read or a
 * lead step whose ancestors include a write (e.g. a feasibility check of designs made against an auxiliary write). The
 * plan is not finished until it is done, so the write's mandatory product gates wait for it.
 */
const followUps = (d: Pick<Draft, "s">) => {
  const live = d.s.plan.order.map((id) => d.s.plan.steps[id]!).filter((step) => step !== undefined && step.status !== "canceled");
  const specs = new Map(live.map((step) => [step.spec.id, step.spec]));
  const writes = new Set(live.filter((step) => step.spec.kind === "write").map((step) => step.spec.id));
  return live.filter((step) => !step.spec.mandatory && !step.spec.requested && (step.spec.kind === "read" || step.spec.kind === "plan")
    && [...ancestors(specs, step.spec.id)].some((id) => writes.has(id)));
};

/**
 * Follow-up reads nobody consumes, all done: their results are for the lead, who must decide what comes next (the next
 * plan version, an owner checkpoint as a typed question, or confirming the plan is complete). One lead step per plan
 * version, added once (durable, idempotent). Plans without such reads (e.g. the default plan) are unaffected.
 */
const continuePlan = (d: Draft) => {
  const all = steps(d).filter((step) => step.status !== "canceled");
  const consumed = new Set(all.flatMap((step) => step.spec.dependsOn));
  const sinks = followUps(d).filter((step) => step.spec.kind === "read" && !consumed.has(step.spec.id));
  if (sinks.length === 0 || !sinks.every((step) => step.status === "done")) return;
  const definition = definitionOf(d.s.policy, d.s.policy.lead, "plan");
  const id = `continue-${d.s.plan.version}`;
  if (definition === null || Object.hasOwn(d.s.plan.steps, id)) return;
  d.s.plan.steps[id] = newStep({
    id, kind: "plan", agent: d.s.policy.lead, definition, dependsOn: sinks.map((step) => step.spec.id), coverage: [], phase: "synthesis",
    mandatory: false, target: null, requested: false,
    scope: `Every step of plan ${d.s.plan.version} after the write has finished (${sinks.map((step) => step.spec.id).join(", ")}); their results are in your context. Decide what comes next as the lead: if the owner asked to approve something at this point, return needs_input with that typed question (never approve it yourself); otherwise propose the next plan version (basedOn ${d.s.plan.version}) for the remaining work. Return no new steps only if the owner's request is fully delivered by the current pull request, which then goes to the final review gates.`,
  });
  d.s.plan.order.push(id);
  d.changed = true;
  note(d, `The steps after ${d.s.policy.lead}'s planned write are done; ${d.s.policy.lead} decides what comes next before the final review gates run.`);
};

/** All of the round's gates for `write` are approved at its SHA: pass it, or resume the writer for the rest. */
const settleRound = (d: Draft, write: StepState) => {
  if (write.status !== "parked" || write.sha === null) return;
  const gates = roundGates(d, write);
  if (gates.length > 0 && !gates.every((gate) => sameSha(gate.approvedSha, write.sha) && gate.status === "done")) return;
  if (write.awaiting.some((id) => !isDone(d, id))) return;
  if (write.complete) {
    write.status = "done";
    write.endedAt = d.at;
    write.responsibility = null;
    // The writer's idle session is no longer needed.
    if (write.sessionId !== null) d.effects.push({ type: "Stop", dispatchId: write.dispatchId ?? `${d.s.id}:${write.spec.id}`, sessionId: write.sessionId });
    d.changed = true;
    return;
  }
  again(d, write, { type: "dependencies", results: dependencyResults(d, write) });
};

const dependencyResults = (d: Draft, write: StepState) =>
  [...roundGates(d, write), ...write.awaiting.map((id) => stepOf(d, id)).filter((step): step is StepState => step !== undefined)]
    .map((step) => {
      const result = lastResult(d, step);
      return {
        step: step.spec.id, agent: step.spec.agent, kind: step.spec.kind, summary: clipped(result?.summary ?? "", 2000),
        verdict: step.approvedSha !== null ? "approve" : step.findings.length > 0 ? "changes_requested" : null, findings: step.findings.slice(0, 20),
      };
    });

/** Resume parked steps whose read dependencies have settled. */
const resumeParked = (d: Draft) => {
  for (const step of steps(d)) {
    if (step.status !== "parked") continue;
    if (step.spec.kind === "write") settleRound(d, step);
    else if (step.awaiting.length > 0 && step.awaiting.every((id) => isDone(d, id))) {
      again(d, step, { type: "dependencies", results: step.awaiting.map((id) => stepOf(d, id)!).map((dep) => ({ step: dep.spec.id, agent: dep.spec.agent, kind: dep.spec.kind, summary: clipped(lastResult(d, dep)?.summary ?? "", 2000), verdict: null, findings: [] })) });
      step.awaiting = [];
    }
  }
};

/** Start every ready step, then derive the feature's status. */
const schedule = (d: Draft) => {
  if (isFinished(d.s)) return;
  resumeParked(d);
  continuePlan(d);
  for (const step of steps(d)) if (ready(d, step)) start(d, step);
  finish(d);
};

const holdsOf = (d: Pick<Draft, "s">) => d.s.plan.order.map((id) => d.s.plan.steps[id]!).filter((step) => step?.status === "held");

/** The feature-level view: finished, blocked (nothing can move without a decision or a fix), or active. */
const finish = (d: Draft) => {
  if (isFinished(d.s)) return;
  const all = steps(d);
  const open = all.filter((step) => step.status !== "done" && step.status !== "canceled");
  const writes = all.filter((step) => step.spec.kind === "write" && step.status !== "canceled");
  if (open.length === 0 && writes.length === 0 && all.length > 0 && d.s.candidate === null) {
    // Every step is done and nothing was written: the feature is answered by what its steps reported.
    d.s.status = "answered";
    d.s.active = [];
    d.s.blocker = null;
    d.changed = true;
    return;
  }
  if (open.length === 0 && (writes.length > 0 || d.s.candidate !== null)) {
    if (d.s.candidate === null) {
      // The writing finished without a pull request: the last writer publishes it, on a fresh session.
      const terminal = writes.at(-1)!;
      again(d, terminal, { type: "continue", remaining: ["Publish the work: push the branch and open the pull request."] }, true);
      for (const next of steps(d)) if (ready(d, next)) start(d, next);
    } else {
      d.s.status = "reviewed_pr";
      d.s.active = [];
      d.s.blocker = null;
      d.s.stage = all.at(-1)?.spec.phase ?? d.s.stage;
      note(d, `Reviewed PR ready for the owner: ${d.s.candidate.pullRequestUrl} at ${d.s.candidate.headSha}. No merge or deployment performed.`);
      d.changed = true;
      return;
    }
  }
  const moving = all.some((step) => step.status === "running" || step.status === "retry_wait" || step.status === "waiting" && ready(d, step))
    || all.some((step) => step.status === "parked" && (roundGates(d, step).some((gate) => gate.status === "running" || gate.status === "retry_wait") || step.awaiting.some((id) => ["running", "retry_wait", "waiting"].includes(stepOf(d, id)?.status ?? ""))));
  const held = holdsOf(d);
  const status: FeatureState["status"] = held.length > 0 && !moving ? "blocked" : "active";
  const first = held.find((step) => step.hold?.responsibility === "owner") ?? held[0];
  const blocker = first?.hold ? (first.hold.question?.question ?? first.hold.reason) : null;
  const stage = (all.find((step) => step.status === "running" || step.status === "retry_wait") ?? held[0] ?? open[0] ?? all.at(-1))?.spec.phase ?? d.s.stage;
  if (status !== d.s.status || blocker !== d.s.blocker || stage !== d.s.stage) d.changed = true;
  d.s.status = status;
  d.s.blocker = blocker;
  d.s.stage = stage;
};

const close = (d: Draft, original: FeatureState): Transition => {
  if (!d.changed && d.effects.length === 0) return { state: original, effects: [] };
  if (d.changed) {
    d.s.version = original.version + 1;
    d.effects.push({ type: "Status", id: `${d.s.id}:status:${d.s.version}` });
  }
  return { state: d.s as FeatureState, effects: d.effects };
};

// ---- outcomes -----------------------------------------------------------------------------------------------------

const applyPlan = (d: Draft, planner: StepState, specs: readonly StepSpec[]) => {
  const next: Record<string, StepState> = {};
  for (const spec of specs) {
    const existing = stepOf(d, spec.id);
    if (existing === undefined) { next[spec.id] = newStep(spec); continue; }
    if (existing.spec.scope !== spec.scope && (existing.status === "running" || existing.status === "parked" || existing.status === "retry_wait")) existing.revision += 1;
    existing.spec = { ...spec, requested: existing.spec.requested };
    next[spec.id] = existing;
  }
  for (const step of steps(d)) {
    if (Object.hasOwn(next, step.spec.id)) continue;
    if (step.status === "done") { next[step.spec.id] = step; continue; }
    fence(d, step);
    step.status = "canceled";
    next[step.spec.id] = step;
  }
  if (!Object.hasOwn(next, planner.spec.id)) next[planner.spec.id] = planner;
  d.s.plan.steps = next;
  const order = [...specs.map((spec) => spec.id), ...Object.keys(next).filter((id) => !specs.some((spec) => spec.id === id))];
  d.s.plan.order = [...new Set(order)];
  d.s.plan.version += 1;
  d.changed = true;
};

const fixedSteps = (d: Draft, planner: StepState) =>
  steps(d).filter((step) => step.spec.id === planner.spec.id || (step.status !== "waiting" && step.status !== "canceled")).map((step) => step.spec);

const onPlan = (d: Draft, planner: StepState, claim: Extract<AgentClaim, { kind: "plan" }>) => {
  if (claim.specRevision !== null) d.s.specRevision = claim.specRevision;
  planner.status = "done";
  planner.endedAt = d.at;
  const proposal = proposalOf(claim.plan, d.s.plan.version) ?? (claim.legacyTasks === null ? null : fromLegacyTasks(claim.legacyTasks, d.s.plan.version));
  const onlyBrief = steps(d).every((step) => step.spec.id === planner.spec.id || step.status === "canceled");
  if (proposal === null) {
    if (onlyBrief) applyPlan(d, planner, defaultPlan(d.s.policy, planner.spec));
    return;
  }
  const validation = validatePlan(proposal, d.s.policy, { version: d.s.plan.version, fixed: fixedSteps(d, planner) });
  if (validation.ok) { applyPlan(d, planner, validation.steps); return; }
  // Only a plan that cannot run at all (an agent that does not exist, a cycle) is returned to the lead, every time.
  planner.counters.planRejections += 1;
  again(d, planner, { type: "plan_rejected", rejections: validation.rejections }, planner.counters.planRejections > 1);
};

const onAnswer = (d: Draft, step: StepState, text: string, carriesWork: boolean): boolean => {
  const startedWrite = Object.values(d.s.tasks).some((task) => task.dispatch.kind === "write" || task.dispatch.agent === "coder");
  const reason = step.spec.agent !== d.s.policy.lead ? `${step.spec.agent} cannot finish the feature with an answer; only the lead may.`
    : !text.trim() ? "The lead returned an empty answer."
    : d.s.candidate !== null || startedWrite || carriesWork ? "An answer cannot carry implementation work (candidate, pull request, tasks or writer)."
    : null;
  if (step.spec.agent === d.s.policy.lead && !text.trim()) {
    again(d, step, { type: "reask", detail: "The answer was empty." }, true);
    return false;
  }
  if (reason !== null) {
    // Not the feature's final answer: the step is done and its text is shared; the rest of the plan carries on, and a
    // plan with nothing left finishes on its own (a pull request when one was published, otherwise this answer).
    step.status = "done";
    step.input = null;
    d.changed = true;
    if (text.trim()) note(d, `${step.spec.agent} (${step.spec.id}): ${clipped(text.trim(), 3000)}`);
    return false;
  }
  for (const other of steps(d)) if (other !== step && other.status !== "done") { fence(d, other); other.status = "canceled"; }
  step.status = "done";
  d.s.status = "answered";
  d.s.active = [];
  d.s.blocker = null;
  d.changed = true;
  note(d, text.trim());
  return true;
};

const requestSteps = (d: Draft, requester: StepState, requests: readonly AgentRequest[], complete: boolean) => {
  const added: StepState[] = [];
  const dropped: string[] = [];
  for (const request of requests) {
    const candidates = request.agents.length > 0 ? request.agents
      : Object.keys(d.s.policy.roster).filter((agent) => agent !== requester.spec.agent && Object.hasOwn(d.s.policy.roster[agent]!.definitions, request.capability));
    for (const agent of candidates) {
      const definition = definitionOf(d.s.policy, agent, request.capability);
      if (definition === null) { dropped.push(`${agent}: no deployed definition can run ${request.capability}`); continue; }
      const write = requester.spec.kind === "write" ? requester : null;
      // A gate that already runs in this round (a mandatory or planned gate of a complete candidate) is not duplicated.
      const existing = steps(d).find((step) => step.spec.agent === agent && step.spec.kind === request.capability && step.status !== "canceled"
        && (write === null ? requester.awaiting.includes(step.spec.id) : step.spec.target === write.spec.id && (step.spec.requested || complete)));
      if (existing !== undefined) { if (!added.includes(existing)) added.push(existing); continue; }
      d.s.plan.requests += 1;
      const id = `req-${d.s.plan.requests}-${agent}`.slice(0, 64);
      const spec: StepSpec = {
        id, kind: request.capability, agent, definition, scope: [request.scope, request.why ? `Requested because: ${request.why}` : ""].filter(Boolean).join("\n").slice(0, 4000) || `${request.capability} requested by ${requester.spec.agent}`,
        dependsOn: write === null ? [] : [write.spec.id], coverage: [], phase: request.capability === "read" ? "research" : request.capability === "review" ? "frontend_review" : "qa",
        mandatory: false, target: write !== null && request.capability !== "read" ? write.spec.id : null, requested: true,
      };
      d.s.plan.steps[id] = newStep(spec);
      d.s.plan.order.push(id);
      added.push(d.s.plan.steps[id]!);
    }
  }
  if (dropped.length > 0) {
    d.s.notes = [...d.s.notes, `Dropped agent requests from ${requester.spec.id}: ${dropped.join("; ")}`].slice(-20);
  }
  return { added, dropped };
};

const onOutcome = (d: Draft, step: StepState, outcome: Outcome) => {
  step.lastOutcome = outcome.kind;
  step.responsibility = responsibilityOf(outcome);
  step.endedAt = d.at;
  const bounds = d.s.policy.bounds;
  const write = step.spec.kind === "write";
  // The session ran: a later wait for Boat's start limit is told again.
  if (!(outcome.kind === "retriable_infrastructure" && outcome.code === "no_capacity")) step.waitingUntil = null;
  const authFailed = outcome.kind === "retriable_infrastructure" && outcome.code === "claude_auth_expired";
  step.counters.credentials = authFailed ? (step.counters.credentials ?? 0) + 1 : 0;
  switch (outcome.kind) {
    case "retriable_infrastructure": {
      if (outcome.code === "work_target_moved" && step.spec.kind === "write" && outcome.observedHead && SHA.test(outcome.observedHead) && !sameSha(outcome.observedHead, d.s.workTarget.headSha)) {
        // Someone else pushed to the work branch: never overwrite it. The next attempt continues from the real head,
        // and approvals of the old head no longer count.
        note(d, `The work branch moved outside Board (now at ${outcome.observedHead}). Board continues from that head; nothing was overwritten.`);
        setCandidate(d, outcome.observedHead.toLowerCase(), null);
        step.sha = outcome.observedHead.toLowerCase();
        for (const gate of gatesOf(d, step)) { if (gate.status === "running") fence(d, gate); gate.status = "waiting"; gate.approvedSha = null; }
      }
      return retry(d, step, outcome.code, outcome.retryAfterMs);
    }
    case "environment_failure": {
      step.counters.environment += 1;
      // Each retry is a new VM. The same problem twice in a row will not fix itself (e.g. the sandbox network blocks a
      // download), so the step is held once instead of starting VMs without end.
      if (step.input?.type === "environment" && step.input.problem.kind === outcome.problem.kind && step.input.problem.tool === outcome.problem.tool) {
        return hold(d, step, { responsibility: "operator", kind: "environment_repeated", reason: `${outcome.problem.tool} failed again on a fresh session (${outcome.problem.kind}): ${clipped(outcome.problem.detail, 600)}. Board stopped retrying so it does not keep starting new VMs.`, question: null, evidence: [] });
      }
      // A retry is a fresh session of the same environment, told what failed, so the agent installs what it needs.
      note(d, `${step.spec.agent} (${step.spec.id}) reported an environment problem (${outcome.problem.kind}: ${outcome.problem.tool}). Board is retrying the step on a fresh session and asking the agent to install what it needs.`);
      return again(d, step, { type: "environment", problem: outcome.problem }, true);
    }
    case "policy_restriction":
      return hold(d, step, { responsibility: outcome.responsibility, kind: outcome.code, reason: outcome.detail, question: null, evidence: [] });
    case "unrecoverable_system_failure":
      return hold(d, step, { responsibility: "operator", kind: outcome.code, reason: outcome.detail, question: null, evidence: [] });
    case "human_question":
      return hold(d, step, { responsibility: "owner", kind: "human_question", reason: outcome.question.decision, question: outcome.question, evidence: [] });
    case "needs_reevaluation": {
      step.counters.reevaluations += 1;
      // Re-asked in the same session first; if that did not help, the next re-ask is a fresh session.
      return again(d, step, { type: "reask", detail: outcome.detail }, step.counters.reevaluations > 1);
    }
    case "review_invalid": {
      step.counters.reviewReruns += 1;
      return again(d, step, { type: "review_rerun", detail: outcome.detail }, true);
    }
    case "answered":
      onAnswer(d, step, outcome.text, outcome.carriesWork);
      return;
    case "plan_proposed":
      return onPlan(d, step, outcome.claim);
    case "step_complete":
      step.status = "done";
      step.input = null;
      d.changed = true;
      return;
    case "verdict": {
      const target = targetOf(d, step);
      step.findings = [...outcome.findings];
      if (target === undefined || !sameSha(target.sha, outcome.sha)) { step.status = "waiting"; d.changed = true; return; }
      if (outcome.approve) {
        step.status = "done";
        step.approvedSha = outcome.sha;
        step.input = null;
        d.changed = true;
        return;
      }
      // Changes requested: the round ends; other gates of this SHA are fenced and the writer repairs.
      step.status = "waiting";
      step.approvedSha = null;
      step.input = null;
      for (const gate of gatesOf(d, target)) {
        if (gate !== step && (gate.status === "running" || gate.status === "retry_wait")) { fence(d, gate); gate.status = "waiting"; }
      }
      target.counters.repairs += 1;
      d.s.repairRounds += 1;
      const findings = gatesOf(d, target).flatMap((gate) => gate.findings.map((item) => `${gate.spec.agent}: ${item}`));
      const summary = lastResult(d, step)?.summary ?? "";
      const all = findings.length > 0 ? findings : [`${step.spec.agent}: ${clipped(summary, 2000) || "changes requested"}`];
      const print = fingerprint([target.sha, ...[...all].sort()]);
      target.counters.noProgress = print === target.lastFingerprint ? target.counters.noProgress + 1 : 0;
      target.lastFingerprint = print;
      // The same findings on the same commit again: the writer's session is not getting anywhere, so it restarts fresh.
      const stuck = target.counters.noProgress >= bounds.maxNoProgress;
      if (stuck) target.counters.noProgress = 0;
      note(d, `${step.spec.agent} requested changes on ${target.sha}. ${target.spec.agent} repairs automatically (round ${target.counters.repairs}${stuck ? ", on a fresh session" : ""}).`);
      target.complete = false;
      return again(d, target, { type: "repair", sha: target.sha ?? "", findings: all, checks: [] }, stuck);
    }
    case "work_progress": {
      if (!write) {
        step.counters.continuations += 1;
        const print = fingerprint([null, ...[...outcome.remaining].sort()]);
        // A read step has no commit to show progress; reworded lists still end after a few turns.
        step.counters.noProgress = print === step.lastFingerprint || step.counters.continuations > bounds.maxNoProgress + 1 ? step.counters.noProgress + 1 : 0;
        step.lastFingerprint = print;
        // The same work left twice: what is left is not something this agent can do. The coordinator decides: the
        // step is finished, and the rest is reported. Never a fresh session (a new VM) for the same list.
        if (step.counters.noProgress >= bounds.maxNoProgress) {
          step.counters.noProgress = 0;
          note(d, `${step.spec.agent} (${step.spec.id}) reported the same work left twice, so Board counts the step as finished.${leftOver(outcome.remaining)}`);
          step.status = "done";
          step.input = null;
          step.endedAt = d.at;
          d.changed = true;
          return;
        }
        return again(d, step, { type: "continue", remaining: outcome.remaining });
      }
      const pushed = outcome.sha !== null && !sameSha(outcome.sha, step.sha);
      if (pushed) {
        setCandidate(d, outcome.sha!, null);
        step.sha = outcome.sha;
      }
      step.counters.continuations += 1;
      // Progress is a new commit. The agent rewords its list of what is left from turn to turn, so the wording is not
      // compared: turns that push nothing count toward the decision below.
      step.counters.noProgress = pushed ? 0 : step.counters.noProgress + 1;
      step.lastFingerprint = fingerprint([outcome.sha, ...[...outcome.remaining].sort()]);
      // No new commit and the same work left: the session is not getting anywhere, so it restarts on a fresh one.
      // No new commit and the same work left twice: the agent cannot do what is left (a human review, facts only the
      // owner has, a tool the sandbox lacks). The coordinator decides instead of starting a new VM for the same list:
      // with a published commit and PR, the writer's part is finished and goes to review; without one, it asks the owner.
      if (step.counters.noProgress >= bounds.maxNoProgress) {
        step.counters.noProgress = 0;
        const sha = step.sha;
        const pr = d.s.candidate !== null && sameSha(d.s.candidate.headSha, sha) ? d.s.candidate.pullRequestUrl : null;
        if (sha !== null && pr !== null) {
          note(d, `${step.spec.agent} (${step.spec.id}) pushed ${sha.slice(0, 12)} (${pr}) and reported the same work left twice. Board counts the coding as finished and sends the pull request on.${leftOver(outcome.remaining)}`);
          step.input = null;
          enterReview(d, step, sha, true);
          return;
        }
        return hold(d, step, { responsibility: "owner", kind: "no_progress", reason: `${step.spec.agent} stopped twice with nothing new pushed and the same work left. Reply with what to do, or cancel.${leftOver(outcome.remaining)}`, question: null, evidence: [] });
      }
      return again(d, step, { type: "continue", remaining: outcome.remaining });
    }
    case "ready_for_review": {
      if (!write) { step.status = "done"; d.changed = true; return; }
      if (sameSha(outcome.sha, step.sha) && step.counters.repairs > 0 && step.input?.type === "repair") {
        step.counters.noProgress += 1;
        // The repair produced no new commit again: restart the writer on a fresh session with the same findings.
        if (step.counters.noProgress >= bounds.maxNoProgress) { step.counters.noProgress = 0; return again(d, step, step.input, true); }
      }
      step.input = null;
      setCandidate(d, outcome.sha, outcome.pullRequestUrl);
      enterReview(d, step, outcome.sha, true);
      return;
    }
    case "agent_dependency": {
      const reviews = outcome.requests.filter((request) => request.capability !== "read");
      if (write && reviews.length > 0 && outcome.sha === null) {
        return onOutcome(d, step, { kind: "work_progress", remaining: [...outcome.remaining, "Publish the work: a review needs a pushed commit."], sha: null });
      }
      const { added, dropped } = requestSteps(d, step, outcome.requests, outcome.remaining.length === 0);
      if (added.length === 0) {
        if (dropped.length > 0) note(d, `Board could not schedule the agents ${step.spec.agent} asked for (${dropped.join("; ")}); continuing without them.`);
        if (write && outcome.sha !== null && outcome.pullRequestUrl !== null) return onOutcome(d, step, outcome.remaining.length === 0 ? { kind: "ready_for_review", sha: outcome.sha, pullRequestUrl: outcome.pullRequestUrl } : { kind: "work_progress", remaining: outcome.remaining, sha: outcome.sha });
        return again(d, step, { type: "continue", remaining: outcome.remaining });
      }
      fence(d, step);
      step.awaiting = [...new Set([...step.awaiting, ...added.filter((item) => item.spec.target === null).map((item) => item.spec.id)])];
      if (write && outcome.sha !== null) {
        setCandidate(d, outcome.sha, outcome.pullRequestUrl);
        step.input = null;
        enterReview(d, step, outcome.sha, outcome.remaining.length === 0);
        // Requested reviewers always take part in the round, interim or final.
        if (step.status === "done") step.status = "parked";
      } else {
        step.status = "parked";
      }
      note(d, `${step.spec.agent} asked for ${added.map((item) => `${item.spec.agent} (${item.spec.kind})`).join(", ")}; Board scheduled them${outcome.sha === null ? "" : ` at ${outcome.sha}`} and will resume ${step.spec.agent} with their results.`);
      d.changed = true;
      return;
    }
  }
};

const LEGACY_STATUS: Readonly<Record<TaskResult["status"], (kind: StepKind) => AgentClaim>> = {
  done: () => ({ kind: "complete", testsRun: [], evidence: [] }),
  approve: () => ({ kind: "unparsed", reason: "schema_mismatch" }),
  changes_requested: () => ({ kind: "unparsed", reason: "schema_mismatch" }),
  answered: () => ({ kind: "unparsed", reason: "schema_mismatch" }),
  partial: () => ({ kind: "progress", remaining: [], testsRun: [] }),
  blocked: () => ({ kind: "unparsed", reason: "free_text_blocker" }),
};

/** The claim of a result: its own typed claim, its structured output, or (for results built without one) its status. */
const claimOf = (kind: StepKind, result: TaskResult): AgentClaim => {
  if (result.claim !== undefined) return result.claim;
  if (result.structured !== undefined && result.structured !== null) return parseClaim(kind, result.structured);
  if (result.status === "answered") {
    const carriesWork = result.headSha !== undefined || result.pullRequestUrl !== undefined || (result.blockers?.length ?? 0) > 0;
    return { kind: "answer", text: result.summary, carriesWork };
  }
  if (result.status === "approve" || result.status === "changes_requested") {
    return { kind: "verdict", verdict: result.status, inspectedSha: result.headSha ?? null, findings: result.status === "changes_requested" ? [result.summary] : [], coverage: [], evidence: [...(result.evidence ?? [])] };
  }
  if (kind === "plan" && result.status === "done") return { kind: "plan", specRevision: null, plan: null, legacyTasks: null };
  return LEGACY_STATUS[result.status](kind);
};

/** What `classify` needs to know about the step beyond the turn itself. */
const contextFor = (d: Draft, step: StepState) => {
  const write = step.spec.kind === "write";
  const identity = write ? publishedIdentity(d.s, step.spec.id) : null;
  return {
    kind: step.spec.kind, pinnedSha: targetOf(d, step)?.sha ?? null, coverage: step.spec.coverage,
    previousSha: identity?.sha ?? null,
    pullRequestUrl: write ? identity?.pullRequestUrl ?? d.s.workTarget.pullRequestUrl ?? d.s.candidate?.pullRequestUrl ?? null : null,
    publishedBranch: identity?.branch ?? null,
  };
};

const factsOf = (result: TaskResult, kind: StepKind): RuntimeFacts => result.facts ?? {
  lifecycle: "completed", errorCode: null, retryAfterMs: null,
  pushedSha: kind === "write" && result.headSha !== undefined ? result.headSha : null, branch: null,
  pullRequest: kind === "write" && result.pullRequestUrl !== undefined ? { url: result.pullRequestUrl, number: null, createdThisTurn: false } : null,
  inspectedSha: null, models: null, mismatch: null,
};

// ---- start, migrate -----------------------------------------------------------------------------------------------

export const defaultPolicy = makePolicy({ deployed: null, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research" });
/** Pre-plan (v1) features ran the fixed reviewer pipeline; their upgrade keeps it. */
const legacyPolicy = makePolicy({ deployed: null, researchHugoAgent: "hugo-research", researchPlannerAgent: "planner-research", gates: FIXED_REVIEW_GATES });

export const startFeature = (input: {
  readonly id: string;
  readonly owner: string;
  readonly repository: string;
  readonly request: string;
  readonly maxRepairRounds?: number;
  readonly policy?: FeaturePolicy;
  readonly baseBranch?: string | null;
  readonly at?: number;
}): Transition => {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.id)) throw new Error("Feature id must be 1–64 URL-safe characters");
  if (!input.owner.trim() || !input.request.trim() || !/^[\w.-]+\/[\w.-]+$/.test(input.repository)) {
    throw new Error("Feature requires an owner, request, and owner/repository");
  }
  const maxRepairRounds = input.maxRepairRounds ?? 3;
  if (!Number.isInteger(maxRepairRounds) || maxRepairRounds < 0 || maxRepairRounds > 20) {
    throw new Error("Repair rounds must be an integer between 0 and 20");
  }
  const policy = input.policy ?? defaultPolicy;
  const brief = briefStep(policy);
  const state: FeatureState = {
    id: input.id, owner: input.owner, repository: input.repository, request: input.request, maxRepairRounds,
    version: 1, generation: 1, specRevision: "1", status: "active", stage: "brief", repairRounds: 0, candidate: null,
    blocker: null, tasks: {}, active: [], ownerEvents: [], replies: [], schema: 2, policy,
    plan: { version: 1, replans: 0, requests: 0, order: [brief.id], steps: { [brief.id]: newStep(brief) } },
    directives: [], workTarget: { repository: input.repository, baseBranch: input.baseBranch ?? null, writeBranch: featureBranch(input.id), pullRequestUrl: null, headSha: null, mode: "new", authorizedBy: "feature" },
    checks: {}, notes: [],
  };
  const d = draftOf(state, input.at ?? 0);
  schedule(d);
  return { state: { ...d.s, version: 1 } as FeatureState, effects: d.effects };
};

const LEGACY_STEPS: Readonly<Record<string, readonly string[]>> = {
  brief: ["brief"], research: ["research-hugo", "research-planner"], synthesis: ["synthesis"], implementation: ["implementation"],
  frontend_review: ["gate-felix", "gate-milo"], qa: ["gate-iris"], instrumentation: ["gate-nora", "gate-hugo"],
};
const LEGACY_ORDER = ["brief", "research", "synthesis", "implementation", "frontend_review", "qa", "instrumentation"];
const LEGACY_AGENT_STEP: Readonly<Record<string, string>> = {
  "brief:alex": "brief", "research:hugo": "research-hugo", "research:planner": "research-planner", "synthesis:alex": "synthesis",
  "implementation:coder": "implementation", "frontend_review:felix": "gate-felix", "frontend_review:milo": "gate-milo",
  "qa:iris": "gate-iris", "instrumentation:nora": "gate-nora", "instrumentation:hugo": "gate-hugo",
};

/**
 * A stored feature in the current schema. v1 rows (the fixed stage pipeline) become the default plan: earlier stages
 * done, the current stage's tasks mapped onto its steps. A v1 block is an owner hold only when its result is the
 * lead's structured question; anything else is held for system re-evaluation, never relabelled an owner question.
 */
export const upgradeFeature = (raw: FeatureState | (Omit<FeatureState, "schema" | "policy" | "plan" | "directives" | "workTarget" | "checks" | "notes"> & { schema?: undefined }), policy: FeaturePolicy = legacyPolicy): FeatureState => {
  if ((raw as FeatureState).schema === 2) return raw as FeatureState;
  const v1 = raw as Omit<FeatureState, "schema">;
  const brief = briefStep(policy);
  const specs = defaultPlan(policy, brief);
  const stepsById: Record<string, StepState> = Object.fromEntries(specs.map((spec) => [spec.id, newStep(spec)]));
  const stageIndex = LEGACY_ORDER.indexOf(v1.stage);
  for (const spec of specs) {
    const index = LEGACY_ORDER.findIndex((stage) => LEGACY_STEPS[stage]!.includes(spec.id));
    if (index >= 0 && index < stageIndex || isFinished(v1)) stepsById[spec.id]!.status = "done";
  }
  const write = stepsById["implementation"];
  if (v1.candidate !== null && write !== undefined) {
    write.sha = v1.candidate.headSha;
    write.complete = true;
    if (write.status !== "done" && stageIndex > LEGACY_ORDER.indexOf("implementation")) write.status = "parked";
  }
  const evidence: string[] = [];
  for (const id of v1.active) {
    const task = v1.tasks[id];
    if (task === undefined) continue;
    const stepId = LEGACY_AGENT_STEP[`${task.dispatch.stage}:${task.dispatch.agent}`];
    const step = stepId === undefined ? undefined : stepsById[stepId];
    if (step === undefined) continue;
    step.attempt = 1;
    step.dispatchId = id;
    step.sessionId = task.sessionId;
    if (task.status === "pending" || task.status === "running") step.status = v1.status === "active" ? "running" : "waiting";
    else if (task.status === "completed") {
      const verdict = task.result?.status;
      if (step.spec.target !== null && verdict === "approve" && v1.candidate !== null && sameSha(task.result?.headSha ?? null, v1.candidate.headSha)) {
        step.status = "done";
        step.approvedSha = v1.candidate.headSha;
      } else if (verdict === "done") step.status = "done";
      if (task.result !== null && (verdict === "blocked" || verdict === "partial")) evidence.push(clipped(task.result.summary, 400));
    }
  }
  if (v1.status === "blocked") {
    const blockedTask = v1.active.map((id) => v1.tasks[id]).find((task) => task?.status === "completed" && (task.result?.status === "blocked" || task.result?.status === "partial"));
    const stepId = blockedTask === undefined ? undefined : LEGACY_AGENT_STEP[`${blockedTask.dispatch.stage}:${blockedTask.dispatch.agent}`];
    const step = (stepId === undefined ? undefined : stepsById[stepId]) ?? Object.values(stepsById).find((item) => item.status !== "done");
    if (step !== undefined) {
      const kind = blockedTask?.dispatch.stage === "brief" || blockedTask?.dispatch.stage === "synthesis" ? "plan" : step.spec.kind;
      const claim = blockedTask?.result?.structured === undefined ? null : parseClaim(kind, blockedTask.result.structured);
      step.status = "held";
      step.hold = claim?.kind === "human_question"
        ? { responsibility: "owner", kind: "human_question", reason: claim.question.decision, question: claim.question, evidence: [], at: 0 }
        : { responsibility: "system", kind: "needs_reevaluation", reason: `Held before typed outcomes existed: ${clipped(v1.blocker ?? "no reason recorded", 600)}`, question: null, evidence, at: 0 };
      step.responsibility = step.hold.responsibility;
    }
  }
  const candidate = v1.candidate;
  return {
    ...v1, schema: 2, policy,
    plan: { version: 1, replans: 0, requests: 0, order: specs.map((spec) => spec.id), steps: stepsById },
    directives: [],
    workTarget: { repository: v1.repository, baseBranch: null, writeBranch: null, pullRequestUrl: candidate?.pullRequestUrl ?? null, headSha: candidate?.headSha ?? null, mode: candidate === null ? "new" : "existing", authorizedBy: "feature" },
    checks: {}, notes: [],
  };
};

/** Canonical dispatch descriptions to recover a durable outbox; never invent new IDs on a retry. */
export const pendingDispatches = (state: FeatureState): readonly Dispatch[] =>
  state.status === "active" || state.status === "blocked"
    ? state.active.map((id) => state.tasks[id]!).filter((task) => task?.status === "pending").map((task) => task.dispatch)
    : [];

/** The delivered answer of an answered feature, or null. */
export const answerOf = (state: FeatureState): string | null =>
  state.status !== "answered" ? null
    : Object.values(state.tasks).find((task) => task.result?.status === "answered" || task.result?.claim?.kind === "answer")?.result?.summary.trim() ?? null;

/** The steps of a feature in plan order (for status projections). */
export const planSteps = (state: FeatureState): readonly StepState[] => state.plan.order.map((id) => state.plan.steps[id]!).filter((step) => step !== undefined);

/** Owner, operator or system holds, in plan order. */
export const holds = (state: FeatureState): readonly StepState[] => planSteps(state).filter((step) => step.status === "held");

/** The open owner question or owner-scoped hold, if any: the only state shown as "waiting on you". */
export const ownerHold = (state: FeatureState): StepState | null => holds(state).find((step) => step.hold?.responsibility === "owner") ?? null;

/** The step a dispatch ran for. */
export const stepOfDispatch = (state: FeatureState, dispatchId: string): StepState | null =>
  planSteps(state).find((step) => step.dispatchId === dispatchId) ?? null;

// ---- transition ---------------------------------------------------------------------------------------------------

/** Persist returned state + effects in one storage transaction with an optimistic version check. */
export const transition = (input: FeatureState, event: Event): Transition => {
  const state = upgradeFeature(input, input.policy ?? legacyPolicy);
  const at = "at" in event && typeof event.at === "number" ? event.at : 0;

  if (event.type === "SessionAttached") {
    const task = Object.hasOwn(state.tasks, event.dispatchId) ? state.tasks[event.dispatchId] : undefined;
    if (!task) return { state: input, effects: [] };
    if (task.sessionId !== null && task.sessionId !== event.sessionId) {
      // A duplicate external dispatch is never adopted as a second writer.
      return { state: input, effects: [{ type: "Stop", dispatchId: event.dispatchId, sessionId: event.sessionId }] };
    }
    const step = stepOfDispatch(state, event.dispatchId);
    if (isFinished(state) || task.dispatch.generation !== state.generation || !state.active.includes(event.dispatchId) || task.status === "stopped" || step === null) {
      return { state: input, effects: [{ type: "Stop", dispatchId: event.dispatchId, sessionId: event.sessionId }] };
    }
    if (task.status !== "pending") return { state: input, effects: [] };
    const d = draftOf(state, at);
    d.s.tasks[event.dispatchId] = { ...task, sessionId: event.sessionId, status: "running" };
    stepOf(d, step.spec.id)!.sessionId = event.sessionId;
    d.changed = true;
    return close(d, state);
  }

  if (event.type === "Cancel" || event.type === "OwnerReply") {
    // Finished work is never reopened or silently canceled by a message: the channel explains instead.
    if (event.actor !== state.owner || !event.eventId.trim() || state.ownerEvents.includes(event.eventId) || isFinished(state)) return { state: input, effects: [] };
    if (event.type === "OwnerReply" && !event.text.trim()) return { state: input, effects: [] };
    const d = draftOf(state, at);
    d.s.ownerEvents = [...d.s.ownerEvents, event.eventId];
    d.changed = true;
    if (event.type === "Cancel") {
      for (const step of steps(d)) { fence(d, step); if (step.status !== "done") step.status = "canceled"; }
      for (const id of [...d.s.active]) stopTask(d, id);
      d.s.generation += 1;
      d.s.status = "canceled";
      d.s.active = [];
      d.s.blocker = null;
      note(d, "Feature canceled; stopping its sessions. Pushed work is preserved.");
      return close(d, state);
    }
    const version = (d.s.directives.at(-1)?.version ?? 0) + 1;
    const selected = selectedRepository(event.text);
    if (selected !== null && selected.toLowerCase() !== state.repository.toLowerCase()) {
      for (const step of steps(d)) fence(d, step);
      for (const id of [...d.s.active]) stopTask(d, id);
      const brief = briefStep(d.s.policy);
      d.s.generation += 1;
      d.s.repository = selected;
      d.s.candidate = null;
      d.s.repairRounds = 0;
      d.s.specRevision = `${state.id}:repo:${d.s.generation}`;
      d.s.replies = [...d.s.replies, event.text];
      d.s.directives = [...d.s.directives, { version, eventId: event.eventId, text: event.text, at, applied: "replan" }];
      d.s.plan = { version: d.s.plan.version + 1, replans: 0, requests: 0, order: [brief.id], steps: { [brief.id]: newStep(brief) } };
      d.s.workTarget = { repository: selected, baseBranch: null, writeBranch: featureBranch(state.id), pullRequestUrl: null, headSha: null, mode: "new", authorizedBy: "feature" };
      d.s.status = "active";
      note(d, `Owner selected ${selected}; restarting discovery. Previous work in ${state.repository} is preserved and will not be reused for this target.`);
      schedule(d);
      return close(d, state);
    }
    d.s.replies = [...d.s.replies, event.text];
    const ownerHeld = steps(d).filter((step) => step.status === "held" && step.hold?.responsibility === "owner");
    const otherHeld = steps(d).filter((step) => step.status === "held" && step.hold?.responsibility !== "owner");
    let applied: Directive["applied"];
    if (ownerHeld.length > 0) {
      // The owner's answer resolves the open question(s); the held steps resume with it.
      for (const step of ownerHeld) again(d, step, { type: "answer", question: step.hold?.question?.question ?? step.hold?.reason ?? "", text: event.text });
      applied = "answer";
    } else if (otherHeld.length > 0 && !steps(d).some((step) => step.status === "running" || step.status === "retry_wait")) {
      // An explicit owner nudge on a failed step: try again (counters reset), with the message as a directive.
      for (const step of otherHeld) { step.counters = emptyCounters(); again(d, step, { type: "directive", version, text: event.text }); }
      applied = "retry";
    } else if (steps(d).some((step) => step.spec.kind === "plan" && (step.status === "running" || step.status === "waiting" || step.status === "retry_wait"))) {
      // The lead is planning right now: its in-flight result predates this instruction, so it cannot settle the
      // plan; the lead is asked again (same session) with the directive once that turn ends.
      for (const step of steps(d).filter((item) => item.spec.kind === "plan" && (item.status === "running" || item.status === "waiting" || item.status === "retry_wait"))) {
        if (step.status !== "waiting") step.revision += 1;
        step.input = { type: "directive", version, text: event.text };
      }
      applied = "replan";
    } else if (definitionOf(d.s.policy, d.s.policy.lead, "plan") !== null) {
      // A new instruction mid-work: the lead revises the plan; running steps continue until the revision applies.
      d.s.plan.replans += 1;
      const id = `replan-${version}`;
      d.s.plan.steps[id] = newStep({
        id, kind: "plan", agent: d.s.policy.lead, definition: definitionOf(d.s.policy, d.s.policy.lead, "plan")!,
        scope: `Revise the current plan (version ${d.s.plan.version}) for owner directive ${version}. Keep steps that still apply; return a plan whose basedOn is ${d.s.plan.version}.`,
        dependsOn: [], coverage: [], phase: "synthesis", mandatory: false, target: null, requested: false,
      });
      d.s.plan.steps[id]!.input = { type: "directive", version, text: event.text };
      d.s.plan.order.push(id);
      applied = "replan";
    } else {
      applied = "recorded";
    }
    d.s.directives = [...d.s.directives, { version, eventId: event.eventId, text: event.text, at, applied }];
    schedule(d);
    return close(d, state);
  }

  if (event.type === "CandidateRecovered") {
    const write = planSteps(state).find((step) => step.spec.kind === "write" && step.status === "held");
    if (state.status !== "blocked" || write === undefined || state.candidate !== null || !validCandidate(state.repository, event.candidate)) return { state: input, effects: [] };
    const d = draftOf(state, at);
    setCandidate(d, event.candidate.headSha, event.candidate.pullRequestUrl);
    stepOf(d, write.spec.id)!.sha = event.candidate.headSha;
    d.changed = true;
    note(d, `Draft PR: ${event.candidate.pullRequestUrl} (pushed commit ${event.candidate.headSha}). Board recovered it from the runner and GitHub. It is not reviewed or approved; the feature is still held: ${state.blocker ?? "see status"}`);
    finish(d);
    return close(d, state);
  }

  if (event.type === "PublicationReconciled") {
    const held = Object.hasOwn(state.plan.steps, event.stepId) ? state.plan.steps[event.stepId] : undefined;
    const task = Object.hasOwn(state.tasks, event.dispatchId) ? state.tasks[event.dispatchId] : undefined;
    // Only the false publication hold: a no-change write turn, the step's latest attempt, held because no push was seen.
    if (isFinished(state) || held === undefined || task === undefined || task.result === null || held.spec.kind !== "write"
      || held.status !== "held" || held.hold?.kind !== "no_progress" || task.dispatch.stepId !== held.spec.id || task.dispatch.attempt !== held.attempt
      || task.status !== "completed" || task.dispatch.generation !== state.generation
      || (task.dispatch.revision ?? 0) !== held.revision || !SHA.test(event.checkedOutSha)) return { state: input, effects: [] };
    const facts = factsOf(task.result, "write");
    if (facts.lifecycle !== "completed" || facts.errorCode !== null || facts.pushedSha !== null) return { state: input, effects: [] };
    const d = draftOf(state, at);
    const step = stepOf(d, event.stepId)!;
    const outcome = classify(contextFor(d, step), { ...facts, checkedOutSha: event.checkedOutSha.toLowerCase(), publication: event.publication }, claimOf("write", task.result));
    // Still unpublished work: the hold was right; nothing changes.
    if (outcome.kind === "work_progress") return { state: input, effects: [] };
    if (outcome.kind === "ready_for_review") {
      note(d, `Board verified ${step.spec.id}'s published work from the runtime: the session's checkout and GitHub's open pull request ${outcome.pullRequestUrl} are both at ${outcome.sha}. Nothing new was pushed; the step continues from there.`);
    }
    step.hold = null;
    onOutcome(d, step, outcome);
    schedule(d);
    return close(d, state);
  }

  if (event.type === "SessionWaiting") {
    const step = stepOfDispatch(state, event.dispatchId);
    if (isFinished(state) || step === null || step.status !== "running" || step.dispatchId !== event.dispatchId || step.waitingUntil === event.until) return { state: input, effects: [] };
    const d = draftOf(state, at);
    const live = stepOf(d, step.spec.id)!;
    live.waitingUntil = event.until;
    d.changed = true;
    note(d, startLimitNote(live, event.until));
    return close(d, state);
  }

  if (event.type === "HoldReclassified") {
    const held = Object.hasOwn(state.plan.steps, event.stepId) ? state.plan.steps[event.stepId] : undefined;
    const task = Object.hasOwn(state.tasks, event.dispatchId) ? state.tasks[event.dispatchId] : undefined;
    const code = held?.hold?.kind ?? "";
    // Only a hold the previous rules made: never one the current rules made (a bounded credential hold counts its turns).
    if (isFinished(state) || held === undefined || task === undefined || task.result === null || held.status !== "held"
      || !RECLASSIFIED_CODES.has(code) || held.hold?.responsibility !== "operator" || (held.counters.credentials ?? 0) > 0
      || task.dispatch.stepId !== held.spec.id || task.dispatch.attempt !== held.attempt || task.status !== "completed"
      || task.dispatch.generation !== state.generation || task.result.facts?.errorCode !== code) return { state: input, effects: [] };
    const d = draftOf(state, at);
    const step = stepOf(d, event.stepId)!;
    const outcome = classify(contextFor(d, step), factsOf(task.result, step.spec.kind), claimOf(step.spec.kind, task.result));
    if (outcome.kind !== "retriable_infrastructure") return { state: input, effects: [] };
    step.hold = null;
    note(d, `${step.spec.agent} (${step.spec.id}) was waiting for an operator after "${code}". Board now retries that on a fresh session, so it is retrying automatically.`);
    onOutcome(d, step, outcome);
    schedule(d);
    return close(d, state);
  }

  if (event.type === "CandidateChanged") {
    if (state.status === "canceled" || state.status === "answered" || state.candidate === null || sameSha(state.candidate.headSha, event.candidate.headSha) || !validCandidate(state.repository, event.candidate)) return { state: input, effects: [] };
    const d = draftOf(state, at);
    const write = steps(d).filter((step) => step.spec.kind === "write" && step.status !== "canceled").find((step) => sameSha(step.sha, state.candidate!.headSha))
      ?? steps(d).filter((step) => step.spec.kind === "write" && step.status !== "canceled").at(-1);
    setCandidate(d, event.candidate.headSha, event.candidate.pullRequestUrl);
    d.s.candidate = event.candidate;
    if (write !== undefined) {
      if (write.status === "running" || write.status === "retry_wait") {
        // The writer is still working: its own publication reports the head.
        finish(d);
        return close(d, state);
      }
      const wasDone = write.status === "done";
      if (wasDone || write.status === "parked") enterReview(d, write, event.candidate.headSha, write.complete || wasDone);
      else write.sha = event.candidate.headSha;
    }
    if (d.s.status === "reviewed_pr") d.s.status = "active";
    note(d, "PR head changed; previous approvals no longer satisfy the gates.");
    d.changed = true;
    schedule(d);
    return close(d, state);
  }

  if (event.type === "ChecksObserved") {
    if (!SHA.test(event.sha)) return { state: input, effects: [] };
    const previous = state.checks[event.sha.toLowerCase()];
    if (previous !== undefined && previous.state === event.checks.state && previous.failing.join() === event.checks.failing.join() && previous.pending.join() === event.checks.pending.join() && previous.draft === event.checks.draft) return { state: input, effects: [] };
    const d = draftOf(state, at);
    const entries = Object.entries({ ...d.s.checks, [event.sha.toLowerCase()]: { ...event.checks, failing: event.checks.failing.slice(0, 20), pending: event.checks.pending.slice(0, 20) } });
    d.s.checks = Object.fromEntries(entries.slice(-20));
    d.changed = true;
    return close(d, state);
  }

  if (event.type === "TargetSelected") {
    if (event.actor !== state.owner || state.ownerEvents.includes(event.eventId) || isFinished(state) || !validCandidate(state.repository, { headSha: event.headSha, pullRequestUrl: event.pullRequestUrl })) return { state: input, effects: [] };
    const d = draftOf(state, at);
    d.s.ownerEvents = [...d.s.ownerEvents, event.eventId];
    d.s.workTarget = { repository: state.repository, baseBranch: event.baseBranch, writeBranch: event.branch, pullRequestUrl: event.pullRequestUrl, headSha: event.headSha, mode: "existing", authorizedBy: "owner" };
    d.s.candidate = { headSha: event.headSha, pullRequestUrl: event.pullRequestUrl };
    for (const write of steps(d).filter((step) => step.spec.kind === "write" && step.status !== "done" && step.status !== "canceled")) {
      if (write.status === "running" || write.status === "retry_wait" || write.status === "parked") {
        fence(d, write);
        write.status = "waiting";
        write.fresh = true;
      }
      write.sha = event.headSha;
    }
    note(d, `Board will continue on the existing pull request ${event.pullRequestUrl} (branch ${event.branch}); it will not open another.`);
    d.changed = true;
    schedule(d);
    return close(d, state);
  }

  if (event.type === "RetryDue" || event.type === "Tick") {
    if (isFinished(state)) return { state: input, effects: [] };
    const d = draftOf(state, at);
    for (const step of steps(d)) {
      const due = event.type === "RetryDue"
        ? step.spec.id === event.stepId && step.attempt === event.attempt && step.status === "retry_wait"
        : step.status === "retry_wait" && step.retryAt !== null && step.retryAt <= at;
      if (due) {
        step.status = "waiting";
        step.input = step.input ?? null;
        d.changed = true;
      }
      const awaitingReevaluation = step.status === "held" && step.hold?.kind === "needs_reevaluation" && step.counters.reevaluations === 0
        && (step.hold.responsibility === "system" || step.hold.evidence.includes(REEVALUATION_OFF));
      if (event.type === "Tick" && event.reevaluateLegacy === true && awaitingReevaluation) {
        // A v1 block without a typed reason: one automatic re-ask for a typed result.
        step.counters.reevaluations = 1;
        again(d, step, { type: "reask", detail: step.hold!.reason });
      } else if (event.type === "Tick" && event.reevaluateLegacy === false && awaitingReevaluation && step.hold!.responsibility === "system") {
        // Nobody will re-evaluate it: say so instead of showing work that is not happening.
        hold(d, step, {
          responsibility: "operator", kind: "needs_reevaluation",
          reason: `${step.hold!.reason} Automatic re-evaluation of fixed-pipeline results is turned off (BOARD_LEGACY_REEVALUATION=off), so nothing is running for this step. Reply here to have Board run it again.`,
          question: null, evidence: [REEVALUATION_OFF],
        });
      }
    }
    if (!d.changed) return { state: input, effects: [] };
    schedule(d);
    return close(d, state);
  }

  // AgentFinished
  const task = Object.hasOwn(state.tasks, event.dispatchId) ? state.tasks[event.dispatchId] : undefined;
  const found = stepOfDispatch(state, event.dispatchId);
  if (isFinished(state) || !task || found === null || !state.active.includes(event.dispatchId)
    || task.dispatch.generation !== state.generation || task.status === "completed" || task.status === "stopped") return { state: input, effects: [] };
  const d = draftOf(state, at);
  const step = stepOf(d, found.spec.id)!;
  const result = event.result;
  d.s.tasks[event.dispatchId] = { ...task, status: "completed", result };
  d.s.active = d.s.active.filter((id) => id !== event.dispatchId);
  d.changed = true;
  step.dispatchId = event.dispatchId; // Kept for context; the attempt is over.
  if (result.facts?.models) step.models = result.facts.models;
  if (result.facts?.branch && step.spec.kind === "write" && d.s.workTarget.writeBranch === null) {
    d.s.workTarget = { ...d.s.workTarget, writeBranch: result.facts.branch };
  }
  // A replan changed this step under the running attempt: its result is progress, not completion.
  if ((task.dispatch.revision ?? 0) !== step.revision && result.facts?.lifecycle !== "failed") {
    const observed = factsOf(result, step.spec.kind);
    if (observed.pushedSha !== null && step.spec.kind === "write") { setCandidate(d, observed.pushedSha, observed.pullRequest?.url ?? null); step.sha = observed.pushedSha; }
    again(d, step, step.input?.type === "directive" ? step.input : { type: "directive", version: d.s.directives.at(-1)?.version ?? 0, text: `The step's scope changed while it ran. New scope:\n${step.spec.scope}` });
    schedule(d);
    return close(d, state);
  }
  const kind = step.spec.kind;
  const facts = factsOf(result, kind);
  const outcome = classify(contextFor(d, step), facts, claimOf(kind, result));
  // Writer artifacts are recorded from facts whatever the outcome, so a published PR is never lost: on the feature
  // (its candidate) and on the step that published it (its own identity for later no-change turns).
  if (kind === "write" && facts.pushedSha !== null && SHA.test(facts.pushedSha)) {
    setCandidate(d, facts.pushedSha, facts.pullRequest?.url ?? null);
    step.published = { sha: facts.pushedSha.toLowerCase(), pullRequestUrl: facts.pullRequest?.url ?? d.s.workTarget.pullRequestUrl, branch: facts.branch ?? d.s.workTarget.writeBranch, dispatchId: event.dispatchId, sessionId: task.sessionId };
  }
  if (outcome.kind === "verdict" || outcome.kind === "step_complete" || outcome.kind === "plan_proposed" || outcome.kind === "answered") step.input = null;
  // A held runtime failure carries the runtime's own (redacted downstream) message as its reason.
  const detailed: Outcome = (outcome.kind === "policy_restriction" || outcome.kind === "unrecoverable_system_failure") && facts.errorCode !== null && result.summary.trim()
    ? { ...outcome, detail: clipped(result.summary.trim(), 1500) } : outcome;
  onOutcome(d, step, detailed);
  if (d.s.status !== "answered") schedule(d);
  return close(d, state);
};

// ---- handoff adapter ----------------------------------------------------------------------------------------------

/** The runtime's view of a session turn: the handoff plus anything the runtime reports beside it. */
export interface HandoffInput {
  readonly outcome: string;
  readonly summary: string;
  readonly headSha: string | null;
  readonly pushed: boolean;
  readonly branch?: string;
  readonly pullRequest: { readonly url: string; readonly number?: number; readonly draft?: boolean } | null;
  readonly structured: unknown;
  readonly error?: { readonly code: string; readonly message?: string } | null;
  readonly models?: ModelObservation | null;
  /** The runner's own reading of the checkout (absent from runtimes that predate it). */
  readonly inspected?: { readonly startHead: string | null; readonly head: string | null } | null;
  /** What happened to the pull request this turn, per the runtime (absent from runtimes that predate it). */
  readonly pullRequestChange?: "created" | "existing" | "none";
}

/**
 * Adapt a Sortie handoff into a result: the agent's narrative stays its own, runtime facts are kept beside it, and the
 * typed claim is parsed for the step's kind. Never equates process completion with step success.
 */
export const normalizeHandoff = (dispatch: Dispatch, handoff: HandoffInput, extra: { readonly createdThisTurn?: boolean; readonly retryAfterMs?: number | null } = {}): TaskResult => {
  const value = record(handoff.structured);
  const kind: StepKind = dispatch.kind ?? (dispatch.stage === "implementation" ? "write"
    : dispatch.stage === "brief" || dispatch.stage === "synthesis" ? "plan"
    : dispatch.stage === "research" ? "read" : dispatch.stage === "frontend_review" ? "review" : "verify");
  const write = kind === "write";
  // The implementation's artifacts come only from the runner (what it pushed and opened), never the agent's claims.
  const pushedSha = write && handoff.pushed && handoff.headSha !== null && SHA.test(handoff.headSha) ? handoff.headSha.toLowerCase() : null;
  const runnerPr = write && pushedSha !== null ? handoff.pullRequest ?? null : null;
  const lifecycle: RuntimeFacts["lifecycle"] = handoff.outcome === "completed" || handoff.outcome === "needs_input" ? "completed"
    : handoff.outcome === "stopped" ? "stopped" : handoff.outcome === "vm_lost" ? "lost" : "failed";
  const errorCode = handoff.error?.code ?? (lifecycle === "completed" ? null
    : handoff.outcome === "rate_limited" ? "rate_limited" : handoff.outcome === "timed_out" ? "turn_timeout"
    : handoff.outcome === "budget_exhausted" ? "budget_exhausted" : handoff.outcome === "vm_lost" ? "vm_lost"
    : handoff.outcome === "stopped" ? "stopped" : "runner_failed");
  // The runtime says whether this turn opened the pull request; Board's own comparison is the fallback for old runtimes.
  const createdThisTurn = handoff.pullRequestChange !== undefined ? handoff.pullRequestChange === "created" : extra.createdThisTurn ?? false;
  const inspected = !write && handoff.inspected ? handoff.inspected : null;
  const shaOf = (value: string | null | undefined) => typeof value === "string" && SHA.test(value) ? value.toLowerCase() : null;
  const facts: RuntimeFacts = {
    lifecycle: lifecycle === "stopped" ? "failed" : lifecycle, errorCode, retryAfterMs: extra.retryAfterMs ?? null,
    pushedSha, branch: write && typeof handoff.branch === "string" && handoff.branch !== "" ? handoff.branch : null,
    pullRequest: runnerPr === null ? null : { url: runnerPr.url, number: runnerPr.number ?? null, createdThisTurn, draft: runnerPr.draft ?? null },
    inspectedSha: shaOf(inspected?.head), inspectedStartSha: shaOf(inspected?.startHead), models: handoff.models ?? null, mismatch: null,
    // A writer's checkout is attested whether or not this session pushed: what a no-change turn left on the branch.
    ...(write && handoff.inspected ? { checkedOutSha: shaOf(handoff.inspected.head) } : {}),
  };
  const parsed = parseClaim(kind, handoff.structured);
  // A read-only lead never publishes: an answer that came with a push or a pull request carries work.
  const claim: AgentClaim = parsed.kind === "answer" && (handoff.pushed || handoff.pullRequest !== null) ? { ...parsed, carriesWork: true } : parsed;
  const agentSummary = typeof value["summary"] === "string" && value["summary"].trim() ? value["summary"] : handoff.summary;
  const testsRun = strings(value["testsRun"]).slice(0, 50);
  const blockers = claim.kind === "human_question" ? [claim.question.question]
    : claim.kind === "unparsed" && claim.reason === "free_text_blocker" ? [...strings(value["openQuestions"]), ...(Array.isArray(value["blockers"]) ? value["blockers"] : []).map((item) => typeof item === "string" ? item : typeof record(item)["question"] === "string" ? record(item)["question"] as string : null).filter((item): item is string => item !== null)]
    : [];
  const status: TaskResult["status"] = errorCode !== null ? "blocked"
    : claim.kind === "verdict" ? claim.verdict
    : claim.kind === "answer" ? "answered"
    : claim.kind === "complete" || claim.kind === "plan" ? "done"
    : claim.kind === "progress" || claim.kind === "needs_agent" ? "partial" : "blocked";
  const attested = claim.kind === "verdict" ? claim.inspectedSha : null;
  const structured = json(handoff.structured);
  return {
    status, summary: errorCode !== null && !agentSummary.trim() ? (handoff.error?.message ?? `The session ended (${handoff.outcome}).`) : agentSummary,
    evidence: claim.kind === "verdict" ? claim.evidence : strings(value["evidence"]), blockers, testsRun, claim, facts,
    ...(write ? { ...(pushedSha === null ? {} : { headSha: pushedSha }), ...(runnerPr === null ? {} : { pullRequestUrl: runnerPr.url }) } : attested === null ? {} : { headSha: attested }),
    ...(structured === undefined || structured === null ? {} : { structured }),
  };
};

/** A result the runtime produced without a handoff (lost session, refused dispatch, unconfirmable create, mismatch). */
export const runtimeFailure = (code: string, summary: string, options: { readonly lifecycle?: RuntimeFacts["lifecycle"]; readonly retryAfterMs?: number | null; readonly mismatch?: RuntimeFacts["mismatch"] } = {}): TaskResult => ({
  status: "blocked", summary,
  facts: { lifecycle: options.lifecycle ?? "failed", errorCode: code, retryAfterMs: options.retryAfterMs ?? null, pushedSha: null, branch: null, pullRequest: null, inspectedSha: null, models: null, mismatch: options.mismatch ?? null },
  claim: { kind: "unparsed", reason: "missing" },
});
