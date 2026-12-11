/**
 * Every decision about a session, as pure functions `(state, …, now) → state`.
 *
 *   queued ─▶ provisioning ─▶ running ─▶ (stopping) ─▶ completed | failed | stopped
 *     ▲                                                            │
 *     └────────────────────── prompt (a new VM) ───────────────────┘
 *
 * A transition only records what must happen; `owedWork` derives the effects
 * still owed from the record alone, so an engine restarted at any point picks
 * up exactly where the last committed transition left off.
 */
export { credentialOf, isDuplicateMessage } from "./machine/State.ts";
export { type NewSession, create, canHandOffTo, switchAgent } from "./machine/Creation.ts";
export { fail, stop, stopRequested, revive } from "./machine/Ending.ts";
export { type FollowUp, prompt } from "./machine/Turns.ts";
export { type Frame, frame, connected } from "./machine/Frames.ts";
export { postpone, waitForStarts, queueForStarts, startLimitNotice, utcTime, admit, created, updateVm, provisionRetry, freezePrompts, started, vmGone, stillSilent, deletionAccepted, deletionRetry, deletionReopened, deletionVerified } from "./machine/Vm.ts";
export { pullOpened, pullFailed, slotHeld, leaseHeld, leaseReleased, type McpCall, mcpCalled, warnExpiry, refusePrompt, askForKey, credentialsRemoved, cooldownRecorded, cleanupRetry, flushed, touched } from "./machine/Reports.ts";
export { type TimerKind, timers, advance } from "./machine/Timers.ts";
export { type Work, owedWork, pullDueAt, nextDueAt } from "./machine/Work.ts";
