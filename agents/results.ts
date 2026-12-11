/** Structured results of the sample agents. */
import * as Schema from "effect/Schema";

export const Plan = Schema.Struct({
  summary: Schema.String,
  steps: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      files: Schema.Array(Schema.String),
      risk: Schema.Literals(["low", "medium", "high"]),
    }),
  ),
  openQuestions: Schema.Array(Schema.String),
});
export type Plan = typeof Plan.Type;

/** A decision only the owner can make: what is decided, the options, and the default. */
export const OwnerQuestion = Schema.Struct({
  question: Schema.NonEmptyString,
  decision: Schema.NonEmptyString,
  options: Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(10)),
  default: Schema.optionalKey(Schema.NonEmptyString),
});

/** Another agent this step needs before it can finish (the coordinator validates and schedules it). */
export const AgentNeed = Schema.Struct({
  capability: Schema.Literals(["review", "verify", "read"]),
  agents: Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(6)),
  scope: Schema.NonEmptyString,
  why: Schema.String,
});

/** A machine-actionable problem with the workspace, never a question for the owner. */
export const EnvironmentProblem = Schema.Struct({
  kind: Schema.Literals(["tool_missing", "install_failed", "dependency_fetch", "service_unavailable"]),
  tool: Schema.NonEmptyString,
  detail: Schema.String,
});

export const CodeResult = Schema.Struct({
  status: Schema.Literals(["done", "blocked", "partial"]),
  summary: Schema.String,
  testsRun: Schema.Array(Schema.String),
  followUps: Schema.Array(Schema.String),
  /** v2: work still to do on this step; non-empty means the step continues. */
  remaining: Schema.optionalKey(Schema.Array(Schema.String)),
  /** v2: agents to run before this step can finish (e.g. a review of the pushed commit). */
  needs: Schema.optionalKey(Schema.Array(AgentNeed).check(Schema.isMaxLength(8))),
  /** v2: an environment problem the platform repairs. */
  environment: Schema.optionalKey(EnvironmentProblem),
  /** v2: a decision only the owner can make. */
  question: Schema.optionalKey(OwnerQuestion),
});
export type CodeResult = typeof CodeResult.Type;

export const Review = Schema.Struct({
  verdict: Schema.Literals(["approve", "changes_requested"]),
  findings: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      line: Schema.optionalKey(Schema.Int),
      severity: Schema.Literals(["blocker", "major", "nit"]),
      message: Schema.String,
    }),
  ),
});
export type Review = typeof Review.Type;

/**
 * A lead proposes work; only the coordinator may dispatch it or advance a feature. `answered` ends a read-only
 * question at brief or synthesis: `summary` is the answer, with no tasks, blockers, or candidate.
 */
export const LeadDecision = Schema.Struct({
  status: Schema.Literals(["needs_input", "proposed", "ready_for_reviewed_pr", "answered"]),
  summary: Schema.NonEmptyString,
  repository: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/))),
  /** Opaque coordinator-issued revision; a changed brief invalidates earlier proposals. */
  specRevision: Schema.NonEmptyString,
  acceptanceCriteria: Schema.Array(Schema.NonEmptyString),
  evidence: Schema.Array(Schema.Struct({ source: Schema.NonEmptyString, summary: Schema.NonEmptyString })),
  tasks: Schema.Array(
    Schema.Struct({
      id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/)),
      agent: Schema.Literals(["planner", "coder", "reviewer", "hugo", "felix", "milo", "iris", "nora", "vera", "clara", "jeff"]),
      objective: Schema.NonEmptyString,
      dependsOn: Schema.Array(Schema.NonEmptyString),
      acceptanceCriteria: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
    }),
  ).check(Schema.isMaxLength(24)),
  blockers: Schema.Array(Schema.Struct({
    question: Schema.NonEmptyString,
    reason: Schema.NonEmptyString,
    /** v2: the choices, when the owner picks between known options. */
    options: Schema.optionalKey(Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(10))),
  })),
  /**
   * v2: the executable plan as typed steps. `basedOn` is the plan version supplied in the dispatch. Steps name a
   * kind (read, write, review, verify, answer), a roster agent, a scope and dependencies; the coordinator validates
   * it and always adds the mandatory review gates.
   */
  plan: Schema.optionalKey(Schema.Struct({
    basedOn: Schema.Int,
    steps: Schema.Array(Schema.Struct({
      id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/)),
      kind: Schema.Literals(["read", "write", "review", "verify", "answer"]),
      agent: Schema.NonEmptyString,
      scope: Schema.NonEmptyString,
      dependsOn: Schema.Array(Schema.NonEmptyString),
      coverage: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    })).check(Schema.isMaxLength(24)),
  })),
  candidate: Schema.NullOr(
    Schema.Struct({
      pullRequestUrl: Schema.String.check(Schema.isPattern(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/)),
      headSha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
    }),
  ),
  reviewEvidence: Schema.Array(
    Schema.Struct({
      agent: Schema.Literals(["reviewer", "felix", "milo", "iris", "nora", "hugo", "vera", "clara"]),
      headSha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
      verdict: Schema.Literals(["approve", "changes_requested", "blocked"]),
      evidence: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
    }),
  ),
});
export type LeadDecision = typeof LeadDecision.Type;

/** A verification is evidence about one immutable candidate, rather than process completion. */
export const WorkflowAttestation = Schema.Struct({
  verdict: Schema.Literals(["approve", "changes_requested"]),
  headSha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  summary: Schema.NonEmptyString,
  evidence: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  /** v2: the coverage items the dispatch required (e.g. pages), each inspected at this SHA. */
  coverage: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** v2: specific findings for changes_requested. */
  findings: Schema.optionalKey(Schema.Array(Schema.Struct({ file: Schema.String, message: Schema.NonEmptyString, severity: Schema.Literals(["blocker", "major", "nit"]) }))),
});
export type WorkflowAttestation = typeof WorkflowAttestation.Type;

/**
 * Specialists both write (CodeResult fields) and, on Board review/verify steps, attest a candidate
 * (WorkflowAttestation fields). One object schema carries either; the coordinator reads the fields of the step's kind.
 */
export const AgentResult = Schema.Struct({
  summary: Schema.String,
  status: Schema.optionalKey(CodeResult.fields.status),
  testsRun: Schema.optionalKey(CodeResult.fields.testsRun),
  followUps: Schema.optionalKey(CodeResult.fields.followUps),
  remaining: CodeResult.fields.remaining,
  needs: CodeResult.fields.needs,
  environment: CodeResult.fields.environment,
  question: CodeResult.fields.question,
  verdict: Schema.optionalKey(WorkflowAttestation.fields.verdict),
  headSha: Schema.optionalKey(WorkflowAttestation.fields.headSha),
  evidence: Schema.optionalKey(WorkflowAttestation.fields.evidence),
  coverage: WorkflowAttestation.fields.coverage,
  findings: WorkflowAttestation.fields.findings,
});
export type AgentResult = typeof AgentResult.Type;
