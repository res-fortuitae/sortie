/**
 * One owner message, one truthful outcome, whatever the channel (Slack, Board, Linear). Deterministic commands
 * (`cancel`, `status`) never call a model or Sortie; free text is given to the coordinator, whose answer decides the
 * reply. Callers persist the outcome and deliver the reply; this module only decides them.
 */
import { type Event, type FeatureState, isFinished, ownerHold, QUIET_MS as QUIET, selectedRepository, type Task } from "@sortie/coordinator";
import type { Board } from "@vercel/board";
import * as Effect from "effect/Effect";
import type { Links, Observation } from "./Links.ts";
import { redactSecrets } from "./Redact.ts";
import type { Store } from "./Store.ts";

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const SESSION = /^[\w-]{1,128}$/;
/** No new session events for this long is reported as quiet, never acted on. */
export const QUIET_MS = QUIET;

/**
 * An owner message that names an existing pull request of this repository as the place to continue, e.g.
 * "continue https://github.com/o/r/pull/12" or "use PR #12". Returns the PR number, or null.
 */
export const pullRequestNamed = (text: string, repository: string): number | null => {
  const trimmed = text.trim();
  if (!/\b(?:continue|update|use|target|work on|push to|keep working on)\b/i.test(trimmed)) return null;
  const escaped = repository.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const url = new RegExp(`https://github\\.com/${escaped}/pull/(\\d{1,9})(?![\\d/])`, "i").exec(trimmed);
  const short = /\b(?:PR|pull request)\s*#(\d{1,9})\b/i.exec(trimmed);
  const value = url?.[1] ?? short?.[1];
  return value === undefined ? null : Number(value);
};

export type Command = { readonly kind: "cancel" } | { readonly kind: "status" } | { readonly kind: "text"; readonly text: string };

/** Strict, so ordinary sentences that mention "stop" or "status" stay free text. */
export const parseCommand = (raw: string): Command => {
  const text = raw.trim();
  if (/^(?:cancel|stop)(?:\s+(?:it|this|that|work|the work|everything))?[.!]?$/i.test(text)) return { kind: "cancel" };
  if (/^(?:status|progress|status\s*\??|what(?:'|’)?s the status\??|any (?:progress|update)s?\??|update\??)$/i.test(text)) return { kind: "status" };
  return { kind: "text", text };
};

/** `repo=owner/name`, `repo: owner/name`, or an explicit selection the coordinator also recognises. */
export const repositoryIn = (text: string): string | null => {
  const named = /(?:^|\s)repo(?:sitory)?\s*[=:]\s*([\w.-]+\/[\w.-]+)/i.exec(text)?.[1] ?? selectedRepository(text);
  const repository = named?.replace(/\.+$/, "") ?? null;
  return repository !== null && REPOSITORY.test(repository) ? repository : null;
};

export interface Outcome {
  /** A fixed code for records and tests: never message text. */
  readonly outcome:
    | "canceled" | "already_finished" | "status" | "resumed" | "noted_for_next_stage" | "retargeted"
    | "duplicate" | "finished_clarified" | "pending_canceled" | "repository_selected" | "needs_repository" | "unknown_request"
    | "repository_unchanged" | "replanning" | "retry_requested" | "target_selected" | "target_refused";
  /** What to tell the owner, or null when it was already told (a redelivered message). */
  readonly reply: string | null;
}

const minutes = (ms: number) => {
  const value = Math.max(0, Math.round(ms / 60_000));
  return value < 1 ? "under a minute" : value === 1 ? "1 minute" : value < 120 ? `${value} minutes` : `${Math.round(value / 60)} hours`;
};

/** queued / starting / running / completed / blocked / failed / canceled, derived from stored state only. */
export const assignmentState = (task: Task, observation: Observation | undefined): string => {
  if (task.status === "pending") return "queued";
  if (task.status === "stopped") return "canceled";
  if (task.status === "completed") {
    const status = task.result?.status;
    return status === "blocked" || status === "partial" ? "blocked" : status === "changes_requested" ? "completed (changes requested)" : "completed";
  }
  const session = observation?.sessionStatus;
  if (session === "queued" || session === "starting") return "starting";
  if (session === "failed") return "failed";
  if (session === "stopped" || session === "stopping") return "canceled";
  return "running";
};

/**
 * A factual status from stored state. Only allowlisted fields: agent and stage names, derived states, ages,
 * a well-formed session id, and the coordinator-validated PR. Never tool names, inputs, outputs or credentials.
 */
export const describeStatus = (state: FeatureState, observations: ReadonlyMap<string, Observation>, now: number): string => {
  const lines: string[] = [];
  const stage = state.stage.replaceAll("_", " ");
  switch (state.status) {
    case "active": lines.push(`Status: working — ${stage} stage in ${state.repository}.`); break;
    case "blocked": lines.push(`Status: waiting on you at the ${stage} stage in ${state.repository}.`); break;
    case "reviewed_pr": lines.push(`Status: finished — reviewed PR ready in ${state.repository}. Nothing was merged or deployed.`); break;
    case "answered": lines.push("Status: answered. Nothing is running."); break;
    case "canceled": lines.push("Status: canceled. Nothing is running."); break;
  }
  if (state.status === "active") {
    for (const id of state.active) {
      const task = state.tasks[id];
      if (task === undefined) continue;
      const observation = observations.get(id);
      const derived = assignmentState(task, observation);
      const parts = [`${task.dispatch.agent}: ${derived}`];
      if (task.sessionId !== null && SESSION.test(task.sessionId)) parts.push(`session ${task.sessionId}`);
      if (task.status === "running" && observation !== undefined) {
        const quiet = now - observation.progressedAt.getTime();
        parts.push(quiet >= QUIET_MS
          ? `no new activity for ${minutes(quiet)} (it may be running a long command; Board does not restart it for being quiet)`
          : `last new activity ${minutes(quiet)} ago`);
      } else if (task.status === "running") parts.push("not observed yet");
      lines.push(`- ${parts.join(", ")}`);
    }
  }
  if (state.candidate !== null) {
    lines.push(`PR: ${state.candidate.pullRequestUrl} at ${state.candidate.headSha}${state.status === "reviewed_pr" ? " (reviewed)" : " (not yet reviewed)"}.`);
  }
  if (state.status === "blocked" && state.blocker !== null) lines.push(`Waiting on: ${state.blocker.slice(0, 1500)}`);
  return redactSecrets(lines.join("\n"));
};

const finishedReply = (state: FeatureState): string => {
  switch (state.status) {
    case "reviewed_pr":
      return `This feature is finished: reviewed PR ${state.candidate?.pullRequestUrl ?? "(see the thread)"}${state.candidate === null ? "" : ` at ${state.candidate.headSha}`}. Board never merges, closes or deploys it, and a reply does not reopen it. Send a new request (it can reference this PR) for more work.`;
    case "answered":
      return "This question was already answered in this thread. A reply does not reopen it; send a new request for more.";
    default:
      return "This feature was canceled and nothing is running. A reply does not restart it; send a new request to start again.";
  }
};

export interface ConversationDeps {
  readonly store: Store;
  readonly links: Links;
  /** The bridge's own Board identity; its writes are never owner words. */
  readonly bridge: ReturnType<Board["as"]>;
  readonly ownerActor: string;
  readonly submit: (featureId: string, event: Event) => Effect.Effect<FeatureState, unknown>;
  readonly wake: () => void;
  readonly now: () => number;
  /** The shared status projection, rendered (the same text Slack and Board show). */
  readonly dispatchPaused?: () => boolean;
  readonly statusText?: (state: FeatureState) => Effect.Effect<string, unknown>;
  /** Verify an owner-named pull request with GitHub and make it the work target; the reply, or null if it is not one. */
  readonly selectTarget?: (state: FeatureState, eventId: string, number: number) => Effect.Effect<Outcome, unknown>;
}

export const makeConversation = (deps: ConversationDeps) => {
  const { store, links, bridge } = deps;

  const status = (state: FeatureState) => Effect.gen(function* () {
    if (deps.statusText !== undefined) return yield* deps.statusText(state);
    const observations = yield* links.observations(state.active);
    return describeStatus(state, observations, deps.now());
  });

  /** A request whose feature does not exist yet: held for a repository, or about to start. */
  const pending = Effect.fn("conversation.pending")(function* (taskId: string, command: Command) {
    const thread = yield* Effect.tryPromise(() => bridge.thread(taskId, { limit: 1 })).pipe(Effect.option);
    const task = thread._tag === "Some" && !thread.value.message.deleted ? thread.value.message.task : undefined;
    if (task === undefined) {
      return { outcome: "unknown_request", reply: "Board can no longer find this request. Send a new request to start again." } satisfies Outcome;
    }
    const closed = task.state === "canceled" || task.state === "completed";
    if (command.kind === "cancel") {
      if (!closed) yield* Effect.tryPromise(() => bridge.tasks.cancel(taskId, "Canceled by the owner before work started."));
      yield* links.cancelIntake(taskId);
      return { outcome: "pending_canceled", reply: closed ? "This request is already closed; nothing is running." : "Canceled. No work had started." } satisfies Outcome;
    }
    if (closed) return { outcome: "finished_clarified", reply: "This request was canceled before work started. Send a new request to start again." } satisfies Outcome;
    const labelled = thread._tag === "Some" ? thread.value.message.labels["repo"] : undefined;
    if (command.kind === "status") {
      return {
        outcome: "status",
        reply: deps.dispatchPaused?.() ? "Status: queued — dispatch is paused (drain). Nothing starts until dispatch is enabled; your request is preserved." : task.state === "blocked" ? "Status: not started — Board needs a repository. Reply with repo=owner/name, or cancel."
          : `Status: queued${labelled === undefined ? "" : ` for ${labelled}`}; Board starts it on its next pass.`,
      } satisfies Outcome;
    }
    const repository = repositoryIn(command.text);
    if (repository === null) {
      return {
        outcome: "needs_repository",
        reply: labelled !== undefined && task.state !== "blocked"
          ? `Board is about to start this in ${labelled}. Your message was not added to the request; reply again once it has started, or say cancel.`
          : "Board needs a repository before it can start. Reply with repo=owner/name, or cancel. Your original request is kept as written.",
      } satisfies Outcome;
    }
    yield* Effect.tryPromise(() => bridge.label(taskId, { set: { repo: repository } }));
    yield* links.setIntakeRepository(taskId, repository);
    if (task.state === "blocked") yield* Effect.tryPromise(() => bridge.tasks.unblock(taskId));
    deps.wake();
    return { outcome: "repository_selected", reply: deps.dispatchPaused?.() ? `Repository selected: ${repository}. Dispatch is paused (drain); your original request stays queued.` : `Starting in ${repository} with your original request.` } satisfies Outcome;
  });

  const feature = Effect.fn("conversation.feature")(function* (state: FeatureState, eventId: string, command: Command) {
    if (state.ownerEvents.includes(eventId)) return { outcome: "duplicate", reply: null } satisfies Outcome;
    if (command.kind === "status") return { outcome: "status", reply: yield* status(state) } satisfies Outcome;
    if (isFinished(state)) {
      if (command.kind === "cancel" && state.status === "canceled") return { outcome: "already_finished", reply: "Already canceled; nothing is running." } satisfies Outcome;
      return { outcome: command.kind === "cancel" ? "already_finished" : "finished_clarified", reply: finishedReply(state) } satisfies Outcome;
    }
    if (command.kind === "cancel") {
      const after = yield* deps.submit(state.id, { type: "Cancel", actor: deps.ownerActor, eventId });
      deps.wake();
      return after.status === "canceled"
        ? { outcome: "canceled", reply: "Canceled. Board is stopping its sessions; pushed work is preserved." } satisfies Outcome
        : { outcome: "already_finished", reply: finishedReply(after) } satisfies Outcome;
    }
    // A bare repository selection naming the repository already in use (a repeated or retried selection message)
    // changes nothing: it is not a note for the next stage.
    const named = repositoryIn(command.text);
    if (state.status === "active" && named !== null && named.toLowerCase() === state.repository.toLowerCase()
      && /^repo(?:sitory)?\s*[=:]\s*\S+$/i.test(command.text.trim())) {
      return { outcome: "repository_unchanged", reply: `Board is already working in ${state.repository}; nothing changed. Say status for progress.` } satisfies Outcome;
    }
    const pullRequest = deps.selectTarget === undefined ? null : pullRequestNamed(command.text, state.repository);
    if (pullRequest !== null && deps.selectTarget !== undefined) {
      const selected = yield* deps.selectTarget(state, eventId, pullRequest);
      deps.wake();
      return selected;
    }
    const heldForOwner = ownerHold(state) !== null;
    const after = yield* deps.submit(state.id, { type: "OwnerReply", actor: deps.ownerActor, eventId, text: command.text.slice(0, 20_000), at: deps.now() });
    deps.wake();
    if (!after.ownerEvents.includes(eventId)) {
      // The feature finished between reading and submitting: say what it is now.
      return isFinished(after) ? { outcome: "finished_clarified", reply: finishedReply(after) } satisfies Outcome
        : { outcome: "duplicate", reply: null } satisfies Outcome;
    }
    if (after.repository.toLowerCase() !== state.repository.toLowerCase()) {
      return { outcome: "retargeted", reply: `Switching to ${after.repository}; discovery restarts there. Work in ${state.repository} is preserved but not reused.` } satisfies Outcome;
    }
    const directive = after.directives.at(-1);
    if (heldForOwner || directive?.applied === "answer" || (directive === undefined && state.status === "blocked")) {
      return { outcome: "resumed", reply: `Thanks — resuming the ${after.stage.replaceAll("_", " ")} stage with your answer.` } satisfies Outcome;
    }
    if (directive?.applied === "retry") {
      return { outcome: "retry_requested", reply: "Board is trying the failed step again with your message. This was a platform failure, not something you had to fix." } satisfies Outcome;
    }
    if (directive?.applied === "replan") {
      const running = after.active.map((id) => after.tasks[id]?.dispatch.agent).filter((agent) => agent !== undefined && agent !== after.policy.lead);
      return {
        outcome: "replanning",
        reply: `Noted. ${after.policy.lead} is revising the plan with your instruction${running.length > 0 ? `; ${running.join(" and ")} keep${running.length === 1 ? "s" : ""} working until the revision applies` : ""}. Say cancel to stop instead.`,
      } satisfies Outcome;
    }
    const running = after.active.map((id) => after.tasks[id]?.dispatch.agent).filter((agent) => agent !== undefined);
    if (after.stage === "instrumentation") {
      // No later stage would read it: say so rather than promise delivery.
      return {
        outcome: "noted_for_next_stage",
        reply: "Recorded, but this is the last review stage, so no agent will read it unless a repair round runs. If it changes the work, say cancel and send a new request, or reply again once the PR is ready.",
      } satisfies Outcome;
    }
    return {
      outcome: "noted_for_next_stage",
      reply: `Noted. ${running.length > 0 ? `${running.join(" and ")} keep${running.length === 1 ? "s" : ""} working on the ${after.stage.replaceAll("_", " ")} stage unchanged; ` : ""}your note goes to the next stage Board starts. Say cancel to stop instead.`,
    } satisfies Outcome;
  });

  /** Handle one verified owner message addressed to the Board task `taskId`. */
  const handle = Effect.fn("conversation.handle")(function* (taskId: string, eventId: string, text: string) {
    const command = parseCommand(text);
    const link = yield* links.byTask(taskId);
    const state = link === null ? null : yield* store.loadFeature(link.featureId);
    if (state === null) return yield* pending(taskId, command);
    return yield* feature(state, eventId, command);
  });

  /** A message decided while the request had no feature: always answered as pending intake, even if a feature exists by a retry. */
  const handlePending = Effect.fn("conversation.handlePending")(function* (taskId: string, text: string) {
    return yield* pending(taskId, parseCommand(text));
  });

  return { handle, handlePending, status };
};

export type Conversation = ReturnType<typeof makeConversation>;
