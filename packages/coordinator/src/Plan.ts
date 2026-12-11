/**
 * The executable plan: a validated graph of typed steps. The lead proposes steps as data; this module decides what is
 * allowed (roster capabilities, one writer at a time, no cycles, bounded size) and what must happen (mandatory gates
 * are injected and can never be removed or weakened). Pure.
 */

/** Closed set of step kinds. Each maps to a fixed runtime permission class through the roster. */
export type StepKind = "read" | "plan" | "write" | "review" | "verify" | "answer";
export const STEP_KINDS: readonly StepKind[] = ["read", "plan", "write", "review", "verify", "answer"];

/** Display grouping, compatible with the original stage names. */
export type Phase = "brief" | "research" | "synthesis" | "implementation" | "frontend_review" | "qa" | "instrumentation" | "custom";

/**
 * One allowlisted agent and the deployed Sortie definition that runs each step kind it may perform. A kind that is
 * absent is a capability the agent does not have. Read-only kinds must name read-only definitions (`*-review`,
 * `*-research`, the lead); that mapping is the deployment's, never the plan's.
 */
export interface RosterEntry {
  readonly definitions: Partial<Readonly<Record<StepKind, string>>>;
}
export type Roster = Readonly<Record<string, RosterEntry>>;

/** A gate every feature's final candidate must pass; `after` orders gates (e.g. QA after frontend review). */
export interface GateSpec {
  readonly id: string;
  readonly kind: "review" | "verify";
  readonly agent: string;
  readonly scope: string;
  readonly phase: Phase;
  readonly after: readonly string[];
}

export interface Bounds {
  /** Steps in one plan, including injected gates. */
  readonly maxSteps: number;
  /** Review/CI repair rounds per write step. */
  readonly maxRepairRounds: number;
  /** Runtime (infrastructure) attempts per step before it is a system failure. */
  readonly maxAttempts: number;
  /** Automatic continuations of unfinished work per write step. */
  readonly maxContinuations: number;
  readonly maxEnvironmentRepairs: number;
  /** Consecutive fresh sessions of a step that may fail Claude authentication before it waits for an operator. */
  readonly maxCredentialRetries?: number;
  /** Rounds with an identical fingerprint before the loop is declared stuck. */
  readonly maxNoProgress: number;
  readonly maxReplans: number;
  /** Automatic re-asks for a typed result after an unparsed one. */
  readonly maxReevaluations: number;
  /** Agent requests (inserted steps) per feature. */
  readonly maxRequests: number;
  /** Retry backoff: base and cap, in milliseconds. */
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
}

export const DEFAULT_BOUNDS: Bounds = {
  maxSteps: 32, maxRepairRounds: 3, maxAttempts: 4, maxContinuations: 6, maxEnvironmentRepairs: 2, maxCredentialRetries: 2,
  maxNoProgress: 2, maxReplans: 4, maxReevaluations: 1, maxRequests: 8, retryBaseMs: 30_000, retryMaxMs: 30 * 60_000,
};

/** Repository/deployment-level rules a plan cannot change. Snapshotted into each feature at start. */
export interface FeaturePolicy {
  /** 1: an earlier version's policy, which always had the fixed reviewers. 2: gates only when configured. */
  readonly version: 1 | 2;
  /** The agent that proposes plans and answers questions. */
  readonly lead: string;
  /** The writer of the default plan. */
  readonly writer: string;
  readonly roster: Roster;
  readonly gates: readonly GateSpec[];
  /** Read steps of the default plan. */
  readonly research: readonly { readonly agent: string; readonly scope: string }[];
  /** Require at least one read step before the first write; injected from `research` when a plan has none. */
  readonly auditBeforeWrite: boolean;
  readonly bounds: Bounds;
}

export interface StepProposal {
  readonly id: string;
  readonly kind: StepKind;
  readonly agent: string;
  readonly scope: string;
  readonly dependsOn: readonly string[];
  /** Items a review/verify verdict must explicitly cover (e.g. pages); empty: none required. */
  readonly coverage?: readonly string[];
}

export interface PlanProposal {
  /** The plan version this proposal revises; a proposal against an older plan is stale. */
  readonly basedOn: number;
  readonly steps: readonly StepProposal[];
}

export interface StepSpec {
  readonly id: string;
  readonly kind: StepKind;
  readonly agent: string;
  /** The deployed definition, resolved from the roster when the step is accepted. */
  readonly definition: string;
  readonly scope: string;
  readonly dependsOn: readonly string[];
  readonly coverage: readonly string[];
  readonly phase: Phase;
  /** Injected by policy; cannot be removed or changed by a plan. */
  readonly mandatory: boolean;
  /** For review/verify: the write step whose candidate it gates. */
  readonly target: string | null;
  /** Inserted on an agent's request, not by the lead. */
  readonly requested: boolean;
}

export type PlanRejectionCode =
  | "stale_plan" | "bad_id" | "duplicate_id" | "reserved_id" | "unknown_agent" | "capability" | "empty_scope"
  | "missing_dependency" | "cycle" | "writer_overlap" | "too_many_steps" | "gate_changed" | "review_without_write"
  | "answer_with_write" | "running_step_changed";

export interface PlanRejection {
  readonly code: PlanRejectionCode;
  readonly step: string | null;
  readonly detail: string;
}

export type Validation =
  | { readonly ok: true; readonly steps: readonly StepSpec[] }
  | { readonly ok: false; readonly rejections: readonly PlanRejection[] };

const STEP_ID = /^[a-z][a-z0-9-]{0,63}$/;
export const GATE_PREFIX = "gate-";

export const definitionOf = (policy: FeaturePolicy, agent: string, kind: StepKind): string | null => {
  if (!Object.hasOwn(policy.roster, agent)) return null;
  const definitions = policy.roster[agent]!.definitions;
  // Any agent may take any read-only step: a read, review or verify runs on whichever read-only definition it has.
  return definitions[kind] ?? (READ_ONLY_KINDS.includes(kind) ? READ_ONLY_KINDS.map((other) => definitions[other]).find((value) => value !== undefined) ?? null : null);
};

/** Step kinds that never push: an agent's definition for one serves the others. */
const READ_ONLY_KINDS: readonly StepKind[] = ["read", "review", "verify"];

const phaseOf = (kind: StepKind, id: string): Phase => {
  switch (kind) {
    case "read": return "research";
    case "plan": return id === "brief" ? "brief" : "synthesis";
    case "write": return "implementation";
    case "review": return "frontend_review";
    case "verify": return "qa";
    case "answer": return "synthesis";
  }
};

/** Every step `id` transitively depends on (not including itself). */
export const ancestors = (steps: ReadonlyMap<string, Pick<StepSpec, "dependsOn">>, id: string): ReadonlySet<string> => {
  const seen = new Set<string>();
  const stack = [...(steps.get(id)?.dependsOn ?? [])];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(steps.get(next)?.dependsOn ?? []));
  }
  return seen;
};

const hasCycle = (steps: ReadonlyMap<string, Pick<StepSpec, "dependsOn">>): string | null => {
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    for (const dep of steps.get(id)?.dependsOn ?? []) if (steps.has(dep) && visit(dep)) return true;
    state.set(id, 2);
    return false;
  };
  for (const id of steps.keys()) if (visit(id)) return id;
  return null;
};

/** Mandatory gates for a terminal write step. */
const gatesFor = (policy: FeaturePolicy, write: string): StepSpec[] =>
  policy.gates.flatMap((gate): StepSpec[] => {
    const definition = definitionOf(policy, gate.agent, gate.kind);
    if (definition === null) return [];
    return [{
      id: `${GATE_PREFIX}${gate.id}`, kind: gate.kind, agent: gate.agent, definition, scope: gate.scope,
      dependsOn: [write, ...gate.after.map((after) => `${GATE_PREFIX}${after}`)], coverage: [], phase: gate.phase,
      mandatory: true, target: write, requested: false,
    }];
  });

/** Gates whose agent lacks the capability in this roster: policy says they are mandatory, so the plan cannot pass them. */
export const unsatisfiableGates = (policy: FeaturePolicy): readonly string[] =>
  policy.gates.filter((gate) => definitionOf(policy, gate.agent, gate.kind) === null).map((gate) => gate.id);

/**
 * Validate a proposal against the policy, keeping `fixed` steps (already running or finished) as they are. On success
 * the result is the whole new step list: fixed steps, accepted proposed steps, then injected gates and research.
 */
export const validatePlan = (
  proposal: PlanProposal,
  policy: FeaturePolicy,
  current: { readonly version: number; readonly fixed: readonly StepSpec[] },
): Validation => {
  // The lead's plan is taken as proposed. Only what cannot run at all is rejected: an agent Sortie does not have, a
  // write by an agent with no writing definition, or a dependency cycle. Everything else is repaired, not refused.
  const rejections: PlanRejection[] = [];
  const reject = (code: PlanRejectionCode, step: string | null, detail: string) => { rejections.push({ code, step, detail }); };
  const fixed = new Map(current.fixed.map((step) => [step.id, step]));
  const accepted = new Map<string, StepSpec>(fixed);
  const seen = new Set<string>();
  proposal.steps.forEach((step, index) => {
    const cleaned = String(step.id ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 64);
    let id = STEP_ID.test(cleaned) ? cleaned : `step-${index + 1}`;
    while (seen.has(id)) id = `${id}-${index + 1}`.slice(0, 64);
    seen.add(id);
    const kept = fixed.get(id);
    if (kept !== undefined && (kept.kind !== step.kind || kept.agent !== step.agent)) return; // A started step keeps going as it is.
    if (!STEP_KINDS.includes(step.kind)) { reject("capability", id, `Unknown step kind "${String(step.kind)}".`); return; }
    if (!Object.hasOwn(policy.roster, step.agent)) { reject("unknown_agent", id, `Agent "${String(step.agent).slice(0, 64)}" is not deployed.`); return; }
    const definition = definitionOf(policy, step.agent, step.kind);
    if (definition === null) { reject("capability", id, `Agent "${step.agent}" has no definition that can run ${step.kind} steps.`); return; }
    const scope = typeof step.scope === "string" && step.scope.trim() ? step.scope.trim().slice(0, 4000) : `${step.kind} step ${id}`;
    accepted.set(id, {
      id, kind: step.kind, agent: step.agent, definition, scope,
      dependsOn: [...new Set(Array.isArray(step.dependsOn) ? step.dependsOn : [])], coverage: (step.coverage ?? []).slice(0, 50),
      phase: kept?.phase ?? phaseOf(step.kind, id), mandatory: false, target: null, requested: kept?.requested ?? false,
    });
  });
  if (rejections.length > 0) return { ok: false, rejections };
  // A dependency on a step that does not exist is dropped.
  for (const [id, step] of accepted) {
    const dependsOn = step.dependsOn.filter((dep) => accepted.has(dep) && dep !== id);
    if (dependsOn.length !== step.dependsOn.length) accepted.set(id, { ...step, dependsOn });
  }
  const cyclic = hasCycle(accepted);
  if (cyclic !== null) return { ok: false, rejections: [{ code: "cycle", step: cyclic, detail: "The dependencies form a cycle." }] };

  // Write steps share the one work branch, so unordered writes run one after another in the proposed order.
  const ordered = [...accepted.values()].filter((step) => step.kind === "write");
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i - 1]!, step = accepted.get(ordered[i]!.id)!;
    if (!ancestors(accepted, step.id).has(before.id) && !ancestors(accepted, before.id).has(step.id)) {
      accepted.set(step.id, { ...step, dependsOn: [...step.dependsOn, before.id] });
    }
  }
  const writes = [...accepted.values()].filter((step) => step.kind === "write");
  // A review or verify step inspects the latest write it depends on; with none, it is a read of the repository.
  for (const step of accepted.values()) {
    if (step.kind !== "review" && step.kind !== "verify") continue;
    const before = ancestors(accepted, step.id);
    const targets = writes.filter((write) => before.has(write.id));
    const latest = targets.find((write) => targets.every((other) => other.id === write.id || ancestors(accepted, write.id).has(other.id)));
    accepted.set(step.id, latest === undefined ? { ...step, kind: "read", phase: "research", target: null } : { ...step, target: latest.id });
  }
  const steps = [...accepted.values()];
  // Configured fixed reviewers (none by default) gate the terminal write: the one every other write precedes.
  const terminal = writes.find((write) => writes.every((other) => other.id === write.id || ancestors(accepted, write.id).has(other.id)));
  if (terminal !== undefined) steps.push(...gatesFor(policy, terminal.id).filter((gate) => !accepted.has(gate.id)));
  // A plan of reads alone ends with the lead's answer.
  if (writes.length === 0 && !steps.some((step) => step.kind === "answer")) {
    const definition = definitionOf(policy, policy.lead, "answer");
    if (definition !== null) {
      steps.push({
        id: "answer", kind: "answer", agent: policy.lead, definition, scope: "Answer the owner's request from the results of the steps above.",
        dependsOn: steps.map((step) => step.id),
        coverage: [], phase: "synthesis", mandatory: false, target: null, requested: false,
      });
    }
  }
  return { ok: true, steps };
};

const researchSteps = (policy: FeaturePolicy): StepSpec[] =>
  policy.research.flatMap((item): StepSpec[] => {
    const definition = definitionOf(policy, item.agent, "read");
    return definition === null ? [] : [{
      id: `research-${item.agent}`.slice(0, 64), kind: "read", agent: item.agent, definition, scope: item.scope,
      dependsOn: [], coverage: [], phase: "research", mandatory: false, target: null, requested: false,
    }];
  });

/** The lead's first step. */
export const briefStep = (policy: FeaturePolicy): StepSpec => ({
  id: "brief", kind: "plan", agent: policy.lead, definition: definitionOf(policy, policy.lead, "plan") ?? policy.lead,
  scope: "Interpret the owner's request as the lead and propose a plan.", dependsOn: [], coverage: [], phase: "brief",
  mandatory: false, target: null, requested: false,
});

/**
 * The platform's default plan after a brief that proposed none: research, the lead's synthesis, the writer, and the
 * mandatory gates. `brief` is the completed brief step it follows.
 */
export const defaultPlan = (policy: FeaturePolicy, brief: StepSpec): readonly StepSpec[] => {
  const reads = researchSteps(policy).map((read) => ({ ...read, dependsOn: [brief.id] }));
  const synthesis: StepSpec = {
    id: "synthesis", kind: "plan", agent: policy.lead, definition: definitionOf(policy, policy.lead, "plan") ?? policy.lead,
    scope: "Synthesize the research into a versioned brief and confirm or revise the plan.", dependsOn: reads.map((read) => read.id),
    coverage: [], phase: "synthesis", mandatory: false, target: null, requested: false,
  };
  const writerDefinition = definitionOf(policy, policy.writer, "write");
  const write: StepSpec | null = writerDefinition === null ? null : {
    id: "implementation", kind: "write", agent: policy.writer, definition: writerDefinition,
    scope: "Implement the brief on the feature's work branch and publish it as one pull request.", dependsOn: ["synthesis"],
    coverage: [], phase: "implementation", mandatory: false, target: null, requested: false,
  };
  return [brief, ...reads, synthesis, ...(write === null ? [] : [write, ...gatesFor(policy, write.id)])];
};

/** Legacy lead task agents (v1 `tasks[].agent`) and the step kind they meant. */
const LEGACY_KIND: Readonly<Record<string, StepKind>> = {
  coder: "write", planner: "read", hugo: "read", felix: "review", milo: "review", reviewer: "review",
  iris: "verify", nora: "verify", vera: "review", clara: "write", jeff: "read",
};

/** A v1 lead `tasks` list as a proposal; validation decides whether it is executable. */
export const fromLegacyTasks = (tasks: readonly unknown[], basedOn: number): PlanProposal => ({
  basedOn,
  steps: tasks.flatMap((raw): StepProposal[] => {
    const task = raw !== null && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const agent = typeof task["agent"] === "string" ? task["agent"] : "";
    const criteria = Array.isArray(task["acceptanceCriteria"]) ? task["acceptanceCriteria"].filter((item): item is string => typeof item === "string") : [];
    return [{
      id: typeof task["id"] === "string" ? task["id"] : "",
      kind: LEGACY_KIND[agent] ?? ("unknown" as StepKind),
      agent,
      scope: [typeof task["objective"] === "string" ? task["objective"] : "", ...criteria.map((item) => `- ${item}`)].join("\n").trim(),
      dependsOn: Array.isArray(task["dependsOn"]) ? task["dependsOn"].filter((item): item is string => typeof item === "string") : [],
    }];
  }),
});

/** The v2 `plan` field of a structured result, or null when absent or malformed (validation reports details). */
export const proposalOf = (value: unknown, basedOn: number): PlanProposal | null => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const plan = value as Record<string, unknown>;
  if (!Array.isArray(plan["steps"])) return null;
  return {
    basedOn: typeof plan["basedOn"] === "number" ? plan["basedOn"] : basedOn,
    steps: plan["steps"].slice(0, 64).map((raw): StepProposal => {
      const step = raw !== null && typeof raw === "object" ? raw as Record<string, unknown> : {};
      const strings = (input: unknown) => Array.isArray(input) ? input.filter((item): item is string => typeof item === "string") : [];
      return {
        id: typeof step["id"] === "string" ? step["id"] : "",
        kind: step["kind"] as StepKind,
        agent: typeof step["agent"] === "string" ? step["agent"] : "",
        scope: typeof step["scope"] === "string" ? step["scope"] : "",
        dependsOn: strings(step["dependsOn"]),
        coverage: strings(step["coverage"]),
      };
    }),
  };
};

/** The reviewers an earlier version added to every plan; a deployment may still opt into them. */
export const FIXED_REVIEW_GATES: readonly GateSpec[] = [
  { id: "felix", kind: "review", agent: "felix", scope: "Review visual hierarchy, interface polish, motion and interaction details of the candidate.", phase: "frontend_review", after: [] },
  { id: "milo", kind: "review", agent: "milo", scope: "Review accessibility, usability, responsive behavior and state coverage of the candidate.", phase: "frontend_review", after: [] },
  { id: "iris", kind: "verify", agent: "iris", scope: "Verify the acceptance criteria, regressions and integration behavior of the candidate.", phase: "qa", after: ["felix", "milo"] },
  { id: "nora", kind: "verify", agent: "nora", scope: "Verify operational logs, errors, traces, correlation and alerts for the candidate.", phase: "instrumentation", after: ["iris"] },
  { id: "hugo", kind: "verify", agent: "hugo", scope: "Verify product event definitions, properties and success measurement for the candidate.", phase: "instrumentation", after: ["iris"] },
];

/**
 * The deployment's default policy: the lead, the writer, read-only research and the independent gates of the
 * original pipeline (frontend review → QA → instrumentation). Agents missing from `deployed` are left off the roster.
 */
export const makePolicy = (input: {
  readonly deployed: ReadonlySet<string> | null;
  readonly researchHugoAgent: string | null;
  readonly researchPlannerAgent: string;
  readonly bounds?: Partial<Bounds>;
  /** Reviewers added to every plan; none unless a deployment asks for them. */
  readonly gates?: readonly GateSpec[];
}): FeaturePolicy => {
  // Lead, writer, research and gate definitions are always on the roster: if one is not deployed the engine waits
  // (fail closed) rather than the plan silently losing a gate. Optional agents join only when deployed.
  const optional = (name: string | null): string | null => name !== null && (input.deployed === null || input.deployed.has(name)) ? name : null;
  const entry = (definitions: Partial<Record<StepKind, string | null>>): RosterEntry => ({
    definitions: Object.fromEntries(Object.entries(definitions).filter((pair): pair is [string, string] => typeof pair[1] === "string")),
  });
  const roster: Record<string, RosterEntry> = {
    alex: entry({ plan: "alex", answer: "alex" }),
    coder: entry({ write: "coder" }),
    planner: entry({ read: input.researchPlannerAgent }),
    hugo: entry({ read: input.researchHugoAgent, verify: "hugo-review", write: optional("hugo") }),
    felix: entry({ review: "felix-review", write: optional("felix") }),
    milo: entry({ review: "milo-review", write: optional("milo") }),
    iris: entry({ verify: "iris-review", write: optional("iris") }),
    nora: entry({ verify: "nora-review", write: optional("nora") }),
    reviewer: entry({ review: optional("reviewer") }),
    vera: entry({ write: optional("vera") }),
    clara: entry({ write: optional("clara") }),
    jeff: entry({ write: optional("jeff") }),
  };
  for (const [name, value] of Object.entries(roster)) if (Object.keys(value.definitions).length === 0) delete roster[name];
  return {
    version: 2, lead: "alex", writer: "coder", roster,
    // No fixed reviewers unless configured: the lead's plan decides who reviews what.
    gates: input.gates ?? [],
    research: [
      { agent: "hugo", scope: "Gather user and product evidence for the brief: problem, users, success measures. Report missing data access as missing; never invent evidence." },
      { agent: "planner", scope: "Assess codebase feasibility for the brief: the steps, files and risks of an implementation." },
    ],
    auditBeforeWrite: false,
    bounds: { ...DEFAULT_BOUNDS, ...input.bounds },
  };
};
