/** What a session starts as, and as whom. */
import type { AgentBundle, RepoRef, SessionKey, SessionStarted } from "@sortie/core";
import type { EffectiveLimits } from "../Limits.ts";
import { branchName } from "../Prompt.ts";
import type { SessionState } from "../Record.ts";
import { patch } from "./State.ts";

export interface NewSession {
  readonly key: SessionKey;
  readonly event: SessionStarted;
  readonly bundle: AgentBundle;
  readonly repo: RepoRef;
  readonly limits: EffectiveLimits;
  readonly origin: string;
}

export const create = ({ key, event, bundle, repo, limits, origin }: NewSession, now: number): SessionState => ({
  digests: [],
  record: {
    key,
    source: event.source,
    tenantId: event.tenantId,
    externalSessionId: event.externalSessionId,
    requesterId: event.requester.id,
    origin,
    meta: event.meta,
    metadata: event.metadata ?? {},
    depth: event.depth ?? 0,
    agent: bundle.spec.name,
    environment: bundle.spec.environment,
    auth: bundle.spec.auth,
    push: bundle.spec.git.push,
    openPullRequest: bundle.spec.git.openPullRequest,
    handoffs: bundle.spec.handoffs,
    mcp: bundle.spec.mcp,
    repo,
    // An explicit work target continues that branch (validated by the engine); otherwise a new session branch.
    branch: event.hints.workBranch ?? branchName(event.task, event.externalSessionId),
    ...(event.hints.workBranch === undefined || event.hints.expectedHead === undefined ? {} : { expectedHead: event.hints.expectedHead }),
    ...(event.hints.inspectHead === undefined || bundle.spec.git.push ? {} : { inspectHead: event.hints.inspectHead.toLowerCase() }),
    lease: null,
    limits,
    status: "queued",
    queue: { notBefore: now, announced: null },
    provisions: 0,
    provision: null,
    vm: null,
    tokenHash: null,
    prompts: [],
    nextAgent: null,
    messageIds: event.messageId === undefined ? [] : [event.messageId],
    askedAt: event.at ?? null,
    openPrompts: [],
    turnStartedAt: null,
    finishing: null,
    work: "saved",
    workDueAt: null,
    rescueFailed: false,
    riskAnnounced: false,
    runnerDead: false,
    lingerUntil: null,
    stop: null,
    runnerSeq: 0,
    commandSeq: 0,
    commands: [],
    lastFrameAt: now,
    silentSince: null,
    costUsd: 0,
    vmCostUsd: 0,
    turns: 0,
    vmTurns: 0,
    summary: "",
    structured: null,
    headSha: null,
    commits: 0,
    pushed: false,
    rescue: null,
    pullRequest: null,
    pull: { state: "idle", attempts: 0, nextAt: 0 },
    deletions: [],
    slotHeld: false,
    credentialsHeld: true,
    cooldownDue: null,
    cleanupAt: now,
    eventSeq: 0,
    pendingEvents: [],
    expiryAnnounced: false,
    createdAt: now,
    startedAt: null,
    updatedAt: now,
    endedAt: null,
    error: null,
    handoff: null,
  },
});

/** May a session of an agent with these `handoffs` be handed to `target`? */
export const canHandOffTo = (from: { readonly handoffs: ReadonlyArray<string> }, target: string): boolean =>
  from.handoffs.includes(target);

/** The next VM runs as `bundle`'s agent. */
export const switchAgent = (state: SessionState, bundle: AgentBundle, limits: EffectiveLimits): SessionState =>
  patch(state, {
    agent: bundle.spec.name,
    auth: bundle.spec.auth,
    push: bundle.spec.git.push,
    openPullRequest: bundle.spec.git.openPullRequest,
    handoffs: bundle.spec.handoffs,
    mcp: bundle.spec.mcp,
    limits,
    nextAgent: null,
  });
