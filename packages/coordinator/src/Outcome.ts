/**
 * What a finished turn means. Three inputs stay separate: what the runtime observed (`RuntimeFacts`, from Sortie and
 * GitHub), what the agent claimed (`AgentClaim`, schema-shaped structured output only) and the step it ran for.
 * Routing never reads prose: free text is kept for display, and a result without a typed claim is re-evaluated, never
 * turned into an owner question. Pure.
 */
import type { StepKind } from "./Plan.ts";

export type Json = null | string | number | boolean | Json[] | { [key: string]: Json };

/** Who must act next. Only `owner` is ever shown as "waiting on you". */
export type Responsibility = "agent" | "system" | "owner" | "operator";

export interface ModelObservation {
  /** The model the runtime asked for (the agent definition's, after deployment overrides). */
  readonly requested: string | null;
  /** What the CLI reported at session start. A report, not proof of execution. */
  readonly reported: string | null;
  /** Models that actually answered this turn's API calls; empty when none were observed. */
  readonly executed: readonly string[];
}

/** Facts from the runtime and GitHub only. Never filled from an agent's words. */
export interface RuntimeFacts {
  readonly lifecycle: "completed" | "failed" | "stopped" | "lost" | "no_result";
  readonly errorCode: string | null;
  readonly retryAfterMs: number | null;
  readonly pushedSha: string | null;
  readonly branch: string | null;
  readonly pullRequest: {
    readonly url: string;
    readonly number: number | null;
    readonly createdThisTurn: boolean;
    /** GitHub's draft flag as the runtime received it from GitHub; `null`: not reported (unknown). */
    readonly draft?: boolean | null;
  } | null;
  /**
   * The commit the runner had checked out for a read-only step at the end of its turn, read by the runner from git
   * (never the agent's words); `null` when the runtime does not attest one.
   */
  readonly inspectedSha: string | null;
  /** The commit the runner had checked out when the step started, before the agent ran (runtime-attested). */
  readonly inspectedStartSha?: string | null;
  readonly models: ModelObservation | null;
  /** The session did not match the dispatch: a runtime defect, not an agent outcome. */
  readonly mismatch: "agent" | "repository" | null;
  /** After a compare-and-swap refusal: the work target's actual head, as GitHub reports it now. */
  readonly observedHead?: string | null;
  /**
   * Writes: the commit the runner had checked out when the turn ended, read by the runner from git (`handoff.inspected`).
   * Unlike `pushedSha` it is reported whether or not this session pushed; `null`/absent: not attested.
   */
  readonly checkedOutSha?: string | null;
  /**
   * Writes that pushed nothing this turn: GitHub's view of the step's previously published pull request, checked by the
   * runtime before the step's recorded artifact is accepted again. Absent: not checked (no GitHub, older runtime).
   */
  readonly publication?: PublicationCheck;
}

/** What GitHub reported for a write step's recorded pull request, observed by the runtime (never the agent). */
export interface PublicationCheck {
  /** The step's recorded published head that was checked. */
  readonly sha: string;
  readonly pullRequestUrl: string;
  /** `unverified`: GitHub could not be asked (failure, no access); `missing`: GitHub does not show the pull request. */
  readonly state: "open" | "closed" | "merged" | "missing" | "unverified";
  readonly headSha: string | null;
  readonly headRef: string | null;
  /** The pull request is in the feature's repository and its head branch is in the same repository. */
  readonly sameRepository: boolean;
  /** For `unverified`: GitHub's failure code. */
  readonly detail?: string;
}

export interface OwnerQuestion {
  readonly question: string;
  /** What the decision is about. Required: a free-text blocker is not a question. */
  readonly decision: string;
  readonly options: readonly string[];
  readonly defaultOption: string | null;
}

export interface AgentRequest {
  readonly capability: "review" | "verify" | "read";
  readonly agents: readonly string[];
  readonly scope: string;
  readonly why: string;
}

export interface EnvironmentProblem {
  readonly kind: "tool_missing" | "install_failed" | "dependency_fetch" | "service_unavailable";
  readonly tool: string;
  readonly detail: string;
}

export type AgentClaim =
  | { readonly kind: "complete"; readonly testsRun: readonly string[]; readonly evidence: readonly string[] }
  | { readonly kind: "progress"; readonly remaining: readonly string[]; readonly testsRun: readonly string[] }
  | { readonly kind: "needs_agent"; readonly requests: readonly AgentRequest[]; readonly remaining: readonly string[]; readonly testsRun: readonly string[] }
  | { readonly kind: "human_question"; readonly question: OwnerQuestion }
  | { readonly kind: "environment_problem"; readonly problem: EnvironmentProblem }
  | { readonly kind: "verdict"; readonly verdict: "approve" | "changes_requested"; readonly inspectedSha: string | null; readonly findings: readonly string[]; readonly coverage: readonly string[]; readonly evidence: readonly string[] }
  | { readonly kind: "plan"; readonly specRevision: string | null; readonly plan: unknown; readonly legacyTasks: readonly unknown[] | null }
  /** `carriesWork`: the answer came with implementation artifacts or tasks, so it cannot end the feature. */
  | { readonly kind: "answer"; readonly text: string; readonly carriesWork: boolean }
  | { readonly kind: "unparsed"; readonly reason: "missing" | "schema_mismatch" | "free_text_blocker" };

export type Outcome =
  | { readonly kind: "work_progress"; readonly remaining: readonly string[]; readonly sha: string | null }
  | { readonly kind: "ready_for_review"; readonly sha: string; readonly pullRequestUrl: string }
  | { readonly kind: "step_complete" }
  | { readonly kind: "plan_proposed"; readonly claim: Extract<AgentClaim, { kind: "plan" }> }
  | { readonly kind: "answered"; readonly text: string; readonly carriesWork: boolean }
  | { readonly kind: "agent_dependency"; readonly requests: readonly AgentRequest[]; readonly sha: string | null; readonly pullRequestUrl: string | null; readonly remaining: readonly string[] }
  | { readonly kind: "verdict"; readonly approve: boolean; readonly sha: string; readonly findings: readonly string[]; readonly evidence: readonly string[] }
  | { readonly kind: "review_invalid"; readonly detail: string }
  | { readonly kind: "human_question"; readonly question: OwnerQuestion }
  | { readonly kind: "retriable_infrastructure"; readonly code: string; readonly retryAfterMs: number | null; readonly observedHead?: string | null }
  | { readonly kind: "environment_failure"; readonly problem: EnvironmentProblem }
  | { readonly kind: "policy_restriction"; readonly code: string; readonly detail: string; readonly responsibility: "owner" | "operator" }
  | { readonly kind: "unrecoverable_system_failure"; readonly code: string; readonly detail: string }
  | { readonly kind: "needs_reevaluation"; readonly detail: string };

export const responsibilityOf = (outcome: Outcome): Responsibility => {
  switch (outcome.kind) {
    case "work_progress": return "agent";
    case "human_question": return "owner";
    case "policy_restriction": return outcome.responsibility;
    case "unrecoverable_system_failure": return "operator";
    default: return "system";
  }
};

// ---- runtime error classes ------------------------------------------------------------------------------------

/** Transient: same agent and model, after a backoff (or the provider's retry-after). */
const RETRIABLE = new Set([
  "rate_limited", "provision_failed", "provision_timeout", "no_capacity", "vm_lost", "turn_timeout", "session_timeout",
  "work_at_risk", "runner_failed", "internal", "lost", "no_result", "provider_unavailable", "sortie_unavailable",
  // Another session still holds the branch's write lease (it is given back once that session is confirmed gone).
  "work_target_busy",
  // The VM's Claude credential was revoked or expired: Boat injects the credential when a VM is created, so a running
  // VM keeps the old one while a fresh session gets the current one.
  "claude_auth_expired",
  // The session's own turn or cost cap: a fresh session continues from the pushed branch with a new budget.
  "budget_exhausted",
]);
/** Retriable only on a fresh session (a new VM): resuming the same session cannot help. */
export const FRESH_SESSION_CODES: ReadonlySet<string> = new Set(["lost", "vm_lost", "work_target_moved", "claude_auth_expired", "budget_exhausted", "publication_unverified"]);
/** Retried on a fresh session whenever it is not a known transient (`RETRIABLE`) one: an unknown error. */
export const isKnownRetriable = (code: string): boolean => RETRIABLE.has(code);
/**
 * Codes earlier versions held for an operator that are now retried: a hold of one of these, made before the change,
 * is classified again once (`HoldReclassified`).
 */
export const RECLASSIFIED_CODES: ReadonlySet<string> = new Set(["claude_auth_expired", "budget_exhausted"]);
/** Needs an operator: retrying cannot help and the owner cannot decide it. */
const OPERATOR = new Set([
  "claude_auth_mismatch", "needs_credentials", "sandbox_isolation_unavailable", "unknown_agent",
  "agent_mismatch", "repository_mismatch", "idempotency_unconfirmed", "unsupported_target", "github_unconfigured",
  "github_auth", "sortie_refused",
]);
/** A rule the owner can change (e.g. the PR was closed or comes from a fork). */
const OWNER_POLICY = new Set(["pull_request_closed", "pull_request_merged", "pull_request_fork", "pull_request_missing"]);

export const classifyError = (code: string, retryAfterMs: number | null, detail: string): Outcome => {
  if (code === "repository_not_allowed") return { kind: "policy_restriction", code, detail, responsibility: "operator" };
  if (code === "work_target_moved") return { kind: "retriable_infrastructure", code, retryAfterMs: 0 };
  if (OWNER_POLICY.has(code)) return { kind: "policy_restriction", code, detail, responsibility: "owner" };
  if (OPERATOR.has(code)) return { kind: "unrecoverable_system_failure", code, detail };
  // Anything else is retried on a fresh session: an unknown error is never a reason to stop the work.
  return { kind: "retriable_infrastructure", code, retryAfterMs };
};

// ---- claim parsing ------------------------------------------------------------------------------------------------

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const strings = (value: unknown, max = 50): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").slice(0, max).map((item) => item.slice(0, 2000)) : [];
const text = (value: unknown): string | null => typeof value === "string" && value.trim() !== "" ? value.trim() : null;
const SHA = /^[a-f0-9]{40,64}$/i;

const ENV_KINDS = new Set<EnvironmentProblem["kind"]>(["tool_missing", "install_failed", "dependency_fetch", "service_unavailable"]);

const questionOf = (value: unknown): OwnerQuestion | null => {
  const raw = record(value);
  const question = text(raw["question"]);
  const decision = text(raw["decision"]) ?? text(raw["reason"]);
  if (question === null || decision === null) return null;
  const options = strings(raw["options"], 10);
  const preferred = text(raw["default"]) ?? text(raw["defaultOption"]);
  return { question: question.slice(0, 1000), decision: decision.slice(0, 1000), options, defaultOption: preferred !== null && options.includes(preferred) ? preferred : null };
};

const requestsOf = (value: unknown): AgentRequest[] =>
  (Array.isArray(value) ? value : []).slice(0, 8).flatMap((raw): AgentRequest[] => {
    const item = record(raw);
    const capability = item["capability"];
    if (capability !== "review" && capability !== "verify" && capability !== "read") return [];
    const scope = text(item["scope"]) ?? "";
    return [{ capability, agents: strings(item["agents"], 6), scope: scope.slice(0, 2000), why: (text(item["why"]) ?? "").slice(0, 1000) }];
  });

const findingsOf = (value: unknown): string[] =>
  (Array.isArray(value) ? value : []).slice(0, 40).flatMap((raw): string[] => {
    if (typeof raw === "string") return raw.trim() ? [raw.slice(0, 1000)] : [];
    const item = record(raw);
    const message = text(item["message"]);
    if (message === null) return [];
    const where = [text(item["file"]), typeof item["line"] === "number" ? String(item["line"]) : null].filter((part) => part !== null).join(":");
    return [`${text(item["severity"]) ?? "finding"}${where ? ` ${where}` : ""}: ${message}`.slice(0, 1000)];
  });

/**
 * The typed claim of a structured result, for the kind of step that produced it. v2 fields (`plan`, `question`,
 * `needs`, `environment`, `remaining`, `verdict`) are read first; v1 shapes are mapped only where their meaning is
 * explicit and machine-readable. Anything else is `unparsed`.
 */
export const parseClaim = (kind: StepKind, structured: unknown): AgentClaim => {
  if (structured === null || structured === undefined) return { kind: "unparsed", reason: "missing" };
  if (typeof structured !== "object" || Array.isArray(structured)) return { kind: "unparsed", reason: "schema_mismatch" };
  const value = record(structured);
  const question = questionOf(value["question"]);
  if (question !== null) return { kind: "human_question", question };
  const environment = record(value["environment"]);
  if (ENV_KINDS.has(environment["kind"] as EnvironmentProblem["kind"])) {
    return { kind: "environment_problem", problem: { kind: environment["kind"] as EnvironmentProblem["kind"], tool: (text(environment["tool"]) ?? "unknown").slice(0, 120), detail: (text(environment["detail"]) ?? "").slice(0, 1000) } };
  }
  const testsRun = strings(value["testsRun"]);
  const remaining = [...strings(value["remaining"]), ...(value["status"] === "partial" ? strings(value["followUps"]) : [])];
  const requests = requestsOf(value["needs"]);
  if (requests.length > 0) return { kind: "needs_agent", requests, remaining, testsRun };

  if (kind === "review" || kind === "verify") {
    if (value["verdict"] !== "approve" && value["verdict"] !== "changes_requested") return { kind: "unparsed", reason: "schema_mismatch" };
    const inspected = text(value["headSha"]) ?? text(record(value["candidate"])["headSha"]);
    return {
      kind: "verdict", verdict: value["verdict"], inspectedSha: inspected !== null && SHA.test(inspected) ? inspected.toLowerCase() : null,
      findings: findingsOf(value["findings"]), coverage: strings(value["coverage"]), evidence: strings(value["evidence"]),
    };
  }
  if (kind === "plan" || kind === "answer") {
    if (value["status"] === "answered") {
      const answer = text(value["summary"]);
      const tasks = Array.isArray(value["tasks"]) ? value["tasks"] : [];
      const blockers = Array.isArray(value["blockers"]) ? value["blockers"] : [];
      const carriesWork = (value["candidate"] ?? null) !== null || tasks.length > 0 || blockers.length > 0 || value["plan"] !== undefined;
      return answer === null ? { kind: "unparsed", reason: "schema_mismatch" } : { kind: "answer", text: answer, carriesWork };
    }
    // The lead's typed request for an owner decision: `needs_input` with its questions. The status is the typed
    // signal (the lead's role is to ask); the question text is shown, never interpreted.
    if (value["status"] === "needs_input") {
      const blockers = Array.isArray(value["blockers"]) ? value["blockers"] : [];
      const structuredQuestion = blockers.map(questionOf).find((item) => item !== null) ?? null;
      if (structuredQuestion !== null) return { kind: "human_question", question: structuredQuestion };
      const asked = [...strings(value["openQuestions"], 5), ...blockers.map((item) => typeof item === "string" ? item : text(record(item)["question"])).filter((item): item is string => item !== null)];
      if (asked.length === 0) return { kind: "unparsed", reason: "free_text_blocker" };
      return { kind: "human_question", question: { question: asked.join("\n").slice(0, 1000), decision: (text(value["summary"]) ?? "The lead needs the owner's decision.").slice(0, 1000), options: [], defaultOption: null } };
    }
    if (value["status"] === "proposed" || value["status"] === "ready_for_reviewed_pr" || value["plan"] !== undefined) {
      return {
        kind: "plan", specRevision: text(value["specRevision"]), plan: value["plan"] ?? null,
        legacyTasks: Array.isArray(value["tasks"]) && value["tasks"].length > 0 ? value["tasks"] : null,
      };
    }
    return { kind: "unparsed", reason: "schema_mismatch" };
  }
  if (kind === "read") {
    // Research results are evidence: a summary or plan steps complete the step; open questions are data for the lead.
    if (value["status"] === "blocked" || value["status"] === "needs_input") return { kind: "unparsed", reason: "free_text_blocker" };
    if (text(value["summary"]) !== null || Array.isArray(value["steps"])) return { kind: "complete", testsRun, evidence: strings(value["evidence"]) };
    return { kind: "unparsed", reason: "schema_mismatch" };
  }
  // write
  if (value["status"] === "done" || value["status"] === "ready_for_review") {
    return remaining.length > 0 ? { kind: "progress", remaining, testsRun } : { kind: "complete", testsRun, evidence: strings(value["evidence"]) };
  }
  if (value["status"] === "partial" || value["status"] === "in_progress") return { kind: "progress", remaining, testsRun };
  if (value["status"] === "blocked" || value["status"] === "needs_input") return { kind: "unparsed", reason: "free_text_blocker" };
  return { kind: "unparsed", reason: "schema_mismatch" };
};

// ---- classification -----------------------------------------------------------------------------------------------

export interface StepContext {
  readonly kind: StepKind;
  /** For review/verify: the candidate SHA the step was dispatched to inspect. */
  readonly pinnedSha: string | null;
  /** Coverage the verdict must name, if any. */
  readonly coverage: readonly string[];
  /** For writes: the last SHA this step published before this turn (its own push or an explicit work target). */
  readonly previousSha: string | null;
  /** For writes: the PR already recorded for the work target. */
  readonly pullRequestUrl: string | null;
  /** For writes: the branch the step's recorded publication is on, when known. */
  readonly publishedBranch?: string | null;
}

const same = (a: string | null | undefined, b: string | null | undefined) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * A write turn that pushed nothing but claims completion, for a step that published before: its recorded artifact is
 * accepted only when the runner's checkout is still that commit and GitHub shows the recorded pull request open, in this
 * repository, on the step's branch, at that commit. Returns the outcome that replaces acceptance, or null to accept.
 * Never asks for a new commit when the published work is verified unchanged.
 */
const reconcilePublication = (step: StepContext, facts: RuntimeFacts, previous: string, pr: string): Outcome | null => {
  const checkout = facts.checkedOutSha ?? null;
  if (checkout !== null && !same(checkout, previous)) {
    return { kind: "work_progress", remaining: [`Publish the work: the checkout is at ${checkout}, but this step's published head is ${previous} and nothing was pushed this turn.`], sha: previous };
  }
  const check = facts.publication;
  // Not checked (no GitHub, a runtime that predates the check): the step's own recorded publication stands, as before.
  if (check === undefined) return null;
  if (!same(check.sha, previous) || check.pullRequestUrl !== pr) {
    return { kind: "unrecoverable_system_failure", code: "publication_mismatch", detail: `The runtime checked ${check.pullRequestUrl} at ${check.sha}, not this step's recorded ${pr} at ${previous}.` };
  }
  switch (check.state) {
    case "unverified":
      return { kind: "retriable_infrastructure", code: "publication_unverified", retryAfterMs: null };
    case "missing": return classifyError("pull_request_missing", null, `GitHub does not show the step's published pull request ${pr}.`);
    case "closed": return classifyError("pull_request_closed", null, `The step's published pull request ${pr} is closed.`);
    case "merged": return classifyError("pull_request_merged", null, `The step's published pull request ${pr} is already merged.`);
    case "open": {
      if (!check.sameRepository) return classifyError("pull_request_fork", null, `The pull request ${pr} is not on a branch of this repository.`);
      const branch = step.publishedBranch ?? null;
      if (branch !== null && check.headRef !== null && check.headRef !== branch) {
        return { kind: "unrecoverable_system_failure", code: "publication_mismatch", detail: `The pull request ${pr} is on branch ${check.headRef}, not this step's ${branch}.` };
      }
      // Someone pushed after this step: continue from the real head (approvals of the old head no longer count).
      if (check.headSha === null || !same(check.headSha, previous)) return { kind: "retriable_infrastructure", code: "work_target_moved", retryAfterMs: 0, observedHead: check.headSha };
      return null;
    }
  }
};

/**
 * The outcome of one turn: facts first (the runtime decides whether the turn happened at all), then the claim, checked
 * against facts. A claim that disagrees with an observation loses.
 */
export const classify = (step: StepContext, facts: RuntimeFacts, claim: AgentClaim): Outcome => {
  if (facts.mismatch !== null) return { kind: "unrecoverable_system_failure", code: `${facts.mismatch}_mismatch`, detail: `The session's ${facts.mismatch} does not match the dispatch.` };
  if (facts.lifecycle !== "completed" || facts.errorCode !== null) {
    const code = facts.errorCode ?? facts.lifecycle;
    const outcome = classifyError(code, facts.retryAfterMs, `The ${step.kind} session ended (${facts.lifecycle}${facts.errorCode === null ? "" : `, ${facts.errorCode}`}).`);
    return outcome.kind === "retriable_infrastructure" && facts.observedHead ? { ...outcome, observedHead: facts.observedHead } : outcome;
  }
  const published = facts.pushedSha ?? step.previousSha;
  const pr = facts.pullRequest?.url ?? step.pullRequestUrl;
  switch (claim.kind) {
    case "human_question": return { kind: "human_question", question: claim.question };
    case "environment_problem": return { kind: "environment_failure", problem: claim.problem };
    case "needs_agent": return { kind: "agent_dependency", requests: claim.requests, sha: published, pullRequestUrl: pr, remaining: claim.remaining };
    case "unparsed": return { kind: "needs_reevaluation", detail: claim.reason === "free_text_blocker" ? "The agent reported a blocker without a typed question, request or environment problem." : `The result had no typed outcome (${claim.reason}).` };
    // A result shaped for another kind of step still finishes this one; its text reaches the steps that depend on it.
    case "answer": return step.kind === "plan" || step.kind === "answer" ? { kind: "answered", text: claim.text, carriesWork: claim.carriesWork } : step.kind === "write" ? { kind: "work_progress", remaining: [], sha: published } : { kind: "step_complete" };
    case "plan": return step.kind === "plan" ? { kind: "plan_proposed", claim } : step.kind === "write" ? { kind: "work_progress", remaining: [], sha: published } : { kind: "step_complete" };
    case "verdict": {
      if (step.kind !== "review" && step.kind !== "verify") return step.kind === "write" ? { kind: "work_progress", remaining: [], sha: published } : { kind: "step_complete" };
      // Only the runtime's own reading of the checkout counts: an agent typing the expected SHA proves nothing.
      const inspected = facts.inspectedSha;
      if (step.pinnedSha === null) return { kind: "review_invalid", detail: "No candidate was pinned for this review." };
      if (inspected === null) return { kind: "review_invalid", detail: "The runtime did not attest which commit the reviewer had checked out." };
      const start = facts.inspectedStartSha ?? null;
      if (start !== null && start.toLowerCase() !== inspected.toLowerCase()) {
        return { kind: "review_invalid", detail: `The reviewer's checkout moved during the review (${start.slice(0, 12)} → ${inspected.slice(0, 12)}).` };
      }
      if (inspected === null || inspected.toLowerCase() !== step.pinnedSha.toLowerCase()) {
        return { kind: "review_invalid", detail: `The verdict is for ${inspected ?? "an unidentified commit"}, not the pinned candidate ${step.pinnedSha}.` };
      }
      if (facts.inspectedSha !== null && claim.inspectedSha !== null && facts.inspectedSha.toLowerCase() !== claim.inspectedSha.toLowerCase()) {
        return { kind: "review_invalid", detail: "The attested commit differs from the checked-out commit." };
      }
      return { kind: "verdict", approve: claim.verdict === "approve", sha: step.pinnedSha, findings: claim.findings, evidence: claim.evidence };
    }
    case "progress": return { kind: "work_progress", remaining: claim.remaining, sha: published };
    case "complete": {
      if (step.kind !== "write") return { kind: "step_complete" };
      if (facts.pushedSha === null && step.previousSha !== null && pr !== null) {
        const reconciled = reconcilePublication(step, facts, step.previousSha, pr);
        if (reconciled !== null) return reconciled;
      }
      if (published === null || pr === null) {
        return { kind: "work_progress", remaining: ["Publish the work: no pushed commit and pull request were observed for this step."], sha: published };
      }
      return { kind: "ready_for_review", sha: published, pullRequestUrl: pr };
    }
  }
};

/** A stable fingerprint of a round, for no-progress detection. */
export const fingerprint = (parts: readonly (string | null)[]): string => {
  let hash = 2166136261;
  for (const char of parts.map((part) => part ?? "∅").join("\u0001")) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16);
};
