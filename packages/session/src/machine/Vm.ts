/** The life of one VM, from admission to its verified deletion. */
import type { SandboxDeletion, SandboxId, SessionErrorCode, SessionEventBody } from "@sortie/core";
import { backoff, Timing } from "../Limits.ts";
import { clamp } from "../Prompt.ts";
import { LIVE, type SessionRecord, type SessionState } from "../Record.ts";
import { fail } from "./Ending.ts";
import { emit, patch, silent, whereWorkIs } from "./State.ts";
import { deliverPrompts } from "./Turns.ts";

/** Not now; `announce` is told once per distinct text. */
export const postpone = (state: SessionState, notBefore: number, announce?: SessionEventBody & { readonly text: string }): SessionState => {
  if (state.record.status !== "queued") return state;
  const { queue } = state.record;
  const told = announce === undefined || queue.announced === announce.text ? state : emit(state, announce);
  return patch(told, { queue: { notBefore, announced: announce?.text ?? queue.announced } });
};

/** "21:26 UTC". */
export const utcTime = (at: number): string => `${new Date(at).toISOString().slice(11, 16)} UTC`;

/** What the session says while the provider's VM start allowance is used up; told once per reset time. */
export const startLimitNotice = (until: number): SessionEventBody & { readonly text: string } => ({
  _tag: "RateLimited",
  text: `Boat's hourly VM start limit is reached. Starting automatically at ${utcTime(until)}.`,
  resetsAt: until,
});

/**
 * The provider's VM start allowance is used up: nothing failed. The session keeps its place and tries the create
 * again at `until` (its alarm); the wait uses no create attempt, and the start timeout counts again from `until`.
 */
export const waitForStarts = (state: SessionState, until: number): SessionState => {
  const { record } = state;
  if (record.status !== "provisioning" || record.provision === null) return state;
  const told = record.startLimitUntil === until ? state : emit(state, startLimitNotice(until));
  return patch(told, { startLimitUntil: until, provision: { ...record.provision, startedAt: until, nextAt: until } });
};

/** A queued session waits for the provider's VM starts to come back before it takes a slot. */
export const queueForStarts = (state: SessionState, until: number): SessionState =>
  state.record.status !== "queued" ? state : patch(postpone(state, until, startLimitNotice(until)), { startLimitUntil: until });

/** Admitted: the slot is held and the VM's bearer minted. */
export const admit = (state: SessionState, tokenHash: string, now: number): SessionState =>
  state.record.status === "queued"
    ? patch(state, {
        status: "provisioning",
        provisions: state.record.provisions + 1,
        provision: { startedAt: now, attempts: 0, nextAt: now, includedPrompts: null },
        startLimitUntil: null,
        tokenHash,
        credentialsHeld: true,
        startedAt: state.record.startedAt ?? now,
        vmCostUsd: 0,
        vmTurns: 0,
        runnerSeq: 0,
        lastFrameAt: now,
        error: null,
        handoff: null,
        updatedAt: now,
      })
    : state;

/** The provider returned the VM of provision `provisions`. */
export const created = (state: SessionState, provisions: number, sandboxId: SandboxId, now: number): SessionState => {
  const { record } = state;
  if (record.status === "provisioning" && record.provisions === provisions && record.provision !== null) {
    return patch(state, {
      vm: {
        sandboxId,
        // Before the create, so the deadline never trails the provider's clock.
        deadlineAt: record.provision.startedAt + record.limits.maxSessionSeconds * 1000,
        registered: false,
        ready: false,
        runnerStarted: false,
      },
      provision: { ...record.provision, attempts: 0, nextAt: now },
      startLimitUntil: null,
    });
  }
  // The session moved on while the create was in flight: the VM only has to go.
  return record.vm?.sandboxId === sandboxId || record.deletions.some((deletion) => deletion.sandboxId === sandboxId)
    ? state
    : patch(state, {
        deletions: [...record.deletions, { sandboxId, operationId: null, accepted: false, attempts: 0, nextAt: now }],
      });
};

export const updateVm = (
  state: SessionState,
  sandboxId: SandboxId,
  changes: { readonly registered?: boolean; readonly ready?: boolean },
): SessionState =>
  state.record.vm?.sandboxId === sandboxId ? patch(state, { vm: { ...state.record.vm, ...changes } }) : state;

/** Another provisioning attempt later, or failure once the attempts are used up. */
export const provisionRetry = (
  state: SessionState,
  delayMs: number,
  exhausted: { readonly code: SessionErrorCode; readonly message: string } | null,
  now: number,
): SessionState => {
  const { record } = state;
  if (record.status !== "provisioning" || record.provision === null) return state;
  const attempts = record.provision.attempts + 1;
  return exhausted !== null && attempts >= Timing.maxCreateAttempts
    ? fail(state, exhausted.code, exhausted.message, now)
    : patch(state, { provision: { ...record.provision, attempts, nextAt: now + delayMs } });
};

/** The start request is about to be sent: from here its prompts are fixed. */
export const freezePrompts = (state: SessionState): SessionState => {
  const { provision, prompts } = state.record;
  return provision === null || provision.includedPrompts !== null
    ? state
    : patch(state, { provision: { ...provision, includedPrompts: prompts.length } });
};

/** The runner has its start request. */
export const started = (state: SessionState, now: number): SessionState => {
  const { record } = state;
  if (record.status !== "provisioning" || record.vm === null) return state;
  const included = record.provision?.includedPrompts ?? 0;
  const first = record.prompts.slice(0, included).join("\n\n") || "(the task)";
  return deliverPrompts(
    patch(state, {
      status: "running",
      vm: { ...record.vm, ready: true, runnerStarted: true },
      provision: null,
      prompts: record.prompts.slice(included),
      openPrompts: [first],
      turnStartedAt: now,
      work: "none",
      lastFrameAt: now,
      updatedAt: now,
    }),
    now,
  );
};

/** The provider has no such VM any more. */
export const vmGone = (state: SessionState, sandboxId: SandboxId, reason: string | null, now: number): SessionState =>
  state.record.vm?.sandboxId === sandboxId && LIVE.has(state.record.status)
    ? fail(
        state,
        state.record.status === "provisioning" ? "provision_failed" : "vm_lost",
        `The sandbox ended${reason ? ` (${clamp(reason, 300)})` : ""}. ${whereWorkIs(state.record)} Send a message to continue.`,
        now,
      )
    : state;

/** Silent, but the provider still has the VM: start the clock on calling it lost. */
export const stillSilent = (state: SessionState, now: number): SessionState =>
  silent(state.record) && state.record.silentSince === null ? patch(state, { silentSince: now }) : state;

const mapDeletion = (
  state: SessionState,
  sandboxId: SandboxId,
  f: (deletion: SessionRecord["deletions"][number]) => SessionRecord["deletions"][number],
): SessionState =>
  patch(state, {
    deletions: state.record.deletions.map((deletion) => (deletion.sandboxId === sandboxId ? f(deletion) : deletion)),
  });

export const deletionAccepted = (state: SessionState, { sandboxId, operationId }: SandboxDeletion, now: number): SessionState =>
  mapDeletion(state, sandboxId, (deletion) => ({ ...deletion, operationId, accepted: true, attempts: 0, nextAt: now }));

export const deletionRetry = (state: SessionState, sandboxId: SandboxId, now: number): SessionState =>
  mapDeletion(state, sandboxId, (deletion) => ({
    ...deletion,
    attempts: deletion.attempts + 1,
    nextAt: now + backoff(deletion.accepted ? Timing.verifyBackoffMs : Timing.terminateBackoffMs, deletion.attempts),
  }));

/** The provider still shows it after "completed": ask again. */
export const deletionReopened = (state: SessionState, sandboxId: SandboxId, now: number): SessionState =>
  deletionRetry(
    mapDeletion(state, sandboxId, (deletion) => ({ ...deletion, accepted: false, operationId: null })),
    sandboxId,
    now,
  );

export const deletionVerified = (state: SessionState, sandboxId: SandboxId): SessionState =>
  patch(state, { deletions: state.record.deletions.filter((deletion) => deletion.sandboxId !== sandboxId) });
