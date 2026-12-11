/**
 * One status projection for every surface (Slack, Board, Linear). Derived from stored state and runtime observations
 * only. Allowlisted fields: agent and step names, derived states, attempt counts, ages, a well-formed session id, the
 * requested and executed models, a fixed command label, and artifacts confirmed by the runtime or GitHub. Never tool
 * arguments, outputs, prompts or credentials. Pure.
 */
import type { ModelObservation, OwnerQuestion, Responsibility } from "./Outcome.ts";
import type { StepKind } from "./Plan.ts";

/** What the runtime last reported about one assignment's session. */
export interface AssignmentObservation {
  readonly sessionStatus: string;
  /** Epoch ms of the last new session event. */
  readonly progressedAt: number;
  readonly observedAt: number;
  /** Epoch ms of the runner's last control frame (its heartbeat); null when the runtime does not report it. */
  readonly heartbeatAt: number | null;
  /** A fixed label (tool name and first command word), never arguments. */
  readonly activeCommand: { readonly label: string; readonly startedAt: number } | null;
  readonly models: ModelObservation | null;
}

export type Headline =
  | "working" | "reviewing" | "retrying" | "waiting_for_capacity" | "waiting_on_ci" | "waiting_on_you" | "sortie_failed"
  | "re_evaluating" | "reviewed_pr" | "answered" | "canceled";

export interface AssignmentStatus {
  readonly step: string;
  readonly kind: StepKind;
  readonly agent: string;
  readonly definition: string;
  readonly state: "queued" | "starting" | "running" | "parked" | "retrying" | "held" | "done" | "canceled" | "waiting";
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly sessionId: string | null;
  readonly requestedModel: string | null;
  /** What the CLI said it would use at start: a report, not proof of execution. */
  readonly reportedModel: string | null;
  /** Models observed answering this assignment; "unknown" when none were reported. */
  readonly executedModels: readonly string[] | "unknown";
  readonly startedAt: number | null;
  readonly lastActivityAt: number | null;
  readonly heartbeatAt: number | null;
  readonly activeCommand: string | null;
  readonly retryAt: number | null;
  readonly retryCode: string | null;
  /** Boat's hourly VM start limit is reached: the step starts on its own at this time. */
  readonly startsAt?: number | null;
  readonly owner: Responsibility | null;
  readonly reason: string | null;
}

export interface FeatureStatus {
  readonly headline: Headline;
  readonly repository: string;
  readonly stage: string;
  readonly responsibility: Responsibility | null;
  readonly question: OwnerQuestion | null;
  readonly holdReason: string | null;
  readonly assignments: readonly AssignmentStatus[];
  readonly artifact: {
    readonly pullRequestUrl: string | null;
    readonly headSha: string | null;
    readonly reviewed: boolean;
    readonly writeBranch: string | null;
    readonly checks: { readonly state: string; readonly failing: readonly string[]; readonly pending: readonly string[] } | null;
    /** From the runtime: whether the PR was opened by the latest turn or already existed. */
    readonly publication: "opened" | "updated" | "none";
    /** GitHub's draft flag (Board's own read of the PR at this commit, else what the runtime got from GitHub); `null`: unknown. */
    readonly draft: boolean | null;
  };
}

const SESSION = /^[\w-]{1,128}$/;

interface StatusInput {
  readonly status: "active" | "blocked" | "canceled" | "reviewed_pr" | "answered";
  readonly repository: string;
  readonly stage: string;
  readonly candidate: { readonly headSha: string; readonly pullRequestUrl: string } | null;
  readonly workTarget?: { readonly writeBranch: string | null } | null;
  readonly checks?: Readonly<Record<string, { readonly state: string; readonly failing: readonly string[]; readonly pending: readonly string[]; readonly draft?: boolean }>>;
  readonly policy?: { readonly bounds: { readonly maxAttempts: number } };
  readonly tasks: Readonly<Record<string, { readonly status: string; readonly sessionId: string | null; readonly result: { readonly facts?: { readonly pullRequest?: { readonly url?: string; readonly createdThisTurn: boolean; readonly draft?: boolean | null } | null } } | null; readonly dispatch: { readonly kind?: StepKind } }>>;
  readonly plan?: {
    readonly order: readonly string[];
    readonly steps: Readonly<Record<string, {
      readonly spec: { readonly id: string; readonly kind: StepKind; readonly agent: string; readonly definition: string };
      readonly status: string; readonly attempt: number; readonly dispatchId: string | null; readonly sessionId: string | null;
      readonly retryAt: number | null; readonly retryCode: string | null; readonly responsibility: Responsibility | null;
      readonly waitingUntil?: number | null;
      readonly hold: { readonly responsibility: string; readonly reason: string; readonly question: OwnerQuestion | null; readonly kind: string } | null;
      readonly models: ModelObservation | null; readonly startedAt: number | null;
    }>>;
  };
}

export const statusOf = (state: StatusInput, observations: ReadonlyMap<string, AssignmentObservation>, _now: number): FeatureStatus => {
  const steps = (state.plan?.order ?? []).map((id) => state.plan!.steps[id]!).filter((step) => step !== undefined);
  const maxAttempts = (state.policy?.bounds.maxAttempts ?? 4) + 1;
  const shown = steps.filter((step) => step.status !== "done" && step.status !== "canceled" && (step.status !== "waiting" || step.retryAt !== null || step.attempt > 0));
  const assignments: AssignmentStatus[] = shown.map((step) => {
    const observation = step.dispatchId === null ? undefined : observations.get(step.dispatchId);
    const task = step.dispatchId === null ? undefined : state.tasks[step.dispatchId];
    const models = observation?.models ?? step.models;
    const session = task?.sessionId ?? step.sessionId;
    const derived: AssignmentStatus["state"] = step.status === "retry_wait" ? "retrying"
      : step.status === "held" ? "held" : step.status === "parked" ? "parked"
      : step.status === "running" ? (task?.status === "pending" ? "queued" : observation === undefined ? "starting" : observation.sessionStatus === "queued" || observation.sessionStatus === "starting" ? "starting" : "running")
      : step.status === "waiting" ? "waiting" : step.status === "done" ? "done" : "canceled";
    return {
      step: step.spec.id, kind: step.spec.kind, agent: step.spec.agent, definition: step.spec.definition, state: derived,
      attempt: step.attempt, maxAttempts, sessionId: session !== null && SESSION.test(session) ? session : null,
      requestedModel: models?.requested ?? null,
      reportedModel: models?.reported ?? null,
      executedModels: models !== null && models.executed.length > 0 ? models.executed : "unknown",
      startedAt: step.startedAt, lastActivityAt: observation?.progressedAt ?? null, heartbeatAt: observation?.heartbeatAt ?? null,
      activeCommand: observation?.activeCommand?.label ?? null, retryAt: step.retryAt, retryCode: step.retryCode,
      startsAt: step.waitingUntil ?? null,
      owner: step.hold === null ? step.responsibility : step.hold.responsibility === "owner" ? "owner" : step.hold.responsibility === "operator" ? "operator" : "system",
      reason: step.hold?.reason ?? null,
    };
  });
  const held = steps.filter((step) => step.status === "held");
  const ownerHeld = held.find((step) => step.hold?.responsibility === "owner");
  const operatorHeld = held.find((step) => step.hold?.responsibility === "operator");
  const systemHeld = held.find((step) => step.hold?.responsibility === "system");
  const running = steps.filter((step) => step.status === "running");
  const retrying = steps.filter((step) => step.status === "retry_wait");
  const sha = state.candidate?.headSha?.toLowerCase() ?? null;
  const checks = sha === null ? null : state.checks?.[sha] ?? null;
  const headline: Headline = state.status === "reviewed_pr" ? "reviewed_pr" : state.status === "answered" ? "answered" : state.status === "canceled" ? "canceled"
    : ownerHeld !== undefined ? "waiting_on_you"
    : operatorHeld !== undefined && running.length === 0 && retrying.length === 0 ? "sortie_failed"
    : systemHeld !== undefined && running.length === 0 && retrying.length === 0 ? "re_evaluating"
    : running.length === 0 && retrying.length > 0 ? (retrying.every((step) => step.retryCode === "no_capacity" || step.retryCode?.startsWith("provision")) ? "waiting_for_capacity" : "retrying")
    : running.length > 0 && running.every((step) => step.spec.kind === "review" || step.spec.kind === "verify") ? (checks?.state === "pending" ? "waiting_on_ci" : "reviewing")
    : "working";
  const lastWrite = Object.values(state.tasks).filter((task) => task.dispatch.kind === "write" && task.result !== null).at(-1);
  const publication = state.candidate === null ? "none" : lastWrite?.result?.facts?.pullRequest?.createdThisTurn === true ? "opened" : "updated";
  const runtimePull = lastWrite?.result?.facts?.pullRequest ?? null;
  const draft = checks?.draft ?? (runtimePull !== null && runtimePull.url === state.candidate?.pullRequestUrl ? runtimePull.draft ?? null : null);
  const focus = ownerHeld ?? operatorHeld ?? systemHeld;
  return {
    headline, repository: state.repository, stage: state.stage,
    responsibility: headline === "waiting_on_you" ? "owner" : headline === "sortie_failed" ? "operator" : headline === "reviewed_pr" || headline === "answered" || headline === "canceled" ? null : "system",
    question: ownerHeld?.hold?.question ?? null, holdReason: focus?.hold?.reason ?? null, assignments,
    artifact: {
      pullRequestUrl: state.candidate?.pullRequestUrl ?? null, headSha: state.candidate?.headSha ?? null,
      reviewed: state.status === "reviewed_pr", writeBranch: state.workTarget?.writeBranch ?? null,
      checks: checks === null ? null : { state: checks.state, failing: checks.failing, pending: checks.pending },
      publication,
      draft: state.candidate === null ? null : draft,
    },
  };
};

const ago = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return minutes < 1 ? "under a minute" : minutes === 1 ? "1 minute" : minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
};

/** No new session events for this long is reported as quiet, never acted on. */
export const QUIET_MS = 20 * 60_000;

const HEADLINE: Readonly<Record<Headline, (status: FeatureStatus) => string>> = {
  working: (status) => `Status: working — ${status.stage.replaceAll("_", " ")} in ${status.repository}.`,
  reviewing: (status) => `Status: reviewing — independent review of the candidate in ${status.repository}.`,
  retrying: (status) => `Status: retrying automatically after a runtime problem in ${status.repository}. Nothing is needed from you.`,
  waiting_for_capacity: (status) => `Status: waiting for runtime capacity in ${status.repository}. Nothing is needed from you.`,
  waiting_on_ci: (status) => `Status: waiting on CI for the candidate in ${status.repository}.`,
  waiting_on_you: (status) => `Status: waiting on you at the ${status.stage.replaceAll("_", " ")} stage in ${status.repository}.`,
  sortie_failed: (status) => `Status: Sortie failed — a platform problem stopped progress in ${status.repository}. This is not a question for you.`,
  re_evaluating: (status) => `Status: re-evaluating — Board is checking a result that had no typed outcome in ${status.repository}.`,
  reviewed_pr: (status) => `Status: finished — reviewed PR ready in ${status.repository}. Nothing was merged or deployed.`,
  answered: () => "Status: answered. Nothing is running.",
  canceled: () => "Status: canceled. Nothing is running.",
};

/** The status as text. Each line is built from allowlisted fields only. */
export const renderStatus = (status: FeatureStatus, now: number): string => {
  const lines = [HEADLINE[status.headline](status)];
  for (const item of status.assignments) {
    const parts = [`${item.agent} (${item.step}, ${item.kind}): ${item.state}`];
    if (item.attempt > 0) parts.push(`attempt ${item.attempt}`);
    if (item.sessionId !== null) parts.push(`session ${item.sessionId}`);
    // Executed is only what answered; requested and reported are shown beside it, never in its place.
    const asked = [item.requestedModel === null ? null : `requested ${item.requestedModel}`, item.reportedModel === null ? null : `reported ${item.reportedModel}`].filter((part) => part !== null);
    parts.push(`model: ${item.executedModels === "unknown" ? "unknown" : item.executedModels.join(", ")}${asked.length === 0 ? "" : ` (${asked.join("; ")})`}`);
    if (item.state === "running" || item.state === "starting") {
      if (item.lastActivityAt !== null) {
        const quiet = now - item.lastActivityAt;
        parts.push(quiet >= QUIET_MS
          ? `no new activity for ${ago(quiet)} (it may be running a long command; Board does not restart it for being quiet)`
          : `last new activity ${ago(quiet)} ago`);
      } else parts.push("not observed yet");
      if (item.heartbeatAt !== null) parts.push(`heartbeat ${ago(now - item.heartbeatAt)} ago`);
      if (item.activeCommand !== null) parts.push(`running ${item.activeCommand}`);
    }
    if ((item.startsAt ?? null) !== null && (item.state === "retrying" || item.state === "starting" || item.state === "queued")) {
      parts.push(`Boat's hourly VM start limit is reached; starts automatically at ${new Date(item.startsAt!).toISOString().slice(11, 16)} UTC`);
    } else if (item.state === "retrying" && item.retryAt !== null) parts.push(`retry at ${new Date(item.retryAt).toISOString()}${item.retryCode === null ? "" : ` after ${item.retryCode}`}`);
    if (item.state === "held" && item.owner !== null) parts.push(item.owner === "owner" ? "needs you" : item.owner === "operator" ? "Sortie failure (operator)" : "re-evaluating");
    lines.push(`- ${parts.join(", ")}`);
  }
  if (status.artifact.pullRequestUrl !== null) {
    const ci = status.artifact.checks === null ? "" : `; CI at this commit: ${status.artifact.checks.state}${status.artifact.checks.failing.length > 0 ? ` (failing: ${status.artifact.checks.failing.slice(0, 5).join(", ")})` : ""}`;
    const publication = status.artifact.reviewed ? "" : status.artifact.publication === "opened" ? "opened by the latest turn, " : status.artifact.publication === "updated" ? "updated, " : "";
    const kind = status.artifact.draft === true ? "draft, " : status.artifact.draft === false ? "open (not a draft), " : "";
    lines.push(`PR: ${status.artifact.pullRequestUrl} at ${status.artifact.headSha} (${kind}${publication}${status.artifact.reviewed ? "reviewed" : "not yet reviewed"})${ci}.`);
  } else if (status.headline !== "answered" && status.headline !== "canceled") lines.push("PR: none confirmed yet.");
  if (status.question !== null) {
    lines.push(`Question: ${status.question.question.slice(0, 1000)}`);
    if (status.question.options.length > 0) lines.push(`Options: ${status.question.options.join(" / ")}${status.question.defaultOption === null ? "" : ` (default: ${status.question.defaultOption})`}`);
  } else if (status.holdReason !== null) {
    lines.push(`${status.headline === "waiting_on_you" ? "Waiting on" : "Reason"}: ${status.holdReason.slice(0, 1500)}`);
  }
  return lines.join("\n");
};
