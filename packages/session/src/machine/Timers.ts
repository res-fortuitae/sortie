/** What happens when nothing else does. */
import { Timing } from "../Limits.ts";
import type { SessionRecord, SessionState } from "../Record.ts";
import { complete, endStop, fail, stop } from "./Ending.ts";
import { patch, silent, warn, whereWorkIs } from "./State.ts";
import { announceRisk, settle } from "./Turns.ts";

export type TimerKind =
  | "provision-timeout"
  | "deadline"
  | "turn-timeout"
  | "linger"
  | "stop-timeout"
  | "lost"
  | "work-report";

interface Timer {
  readonly kind: TimerKind;
  readonly at: number;
}

/** Armed timers, most severe first. */
export const timers = (record: SessionRecord): ReadonlyArray<Timer> => [
  ...(record.status === "stopping" && record.stop ? [{ kind: "stop-timeout" as const, at: record.stop.graceUntil }] : []),
  // A VM kept because its work is at risk is only given up at its deadline.
  ...(silent(record) && record.silentSince !== null && record.work !== "at_risk" && record.work !== "pending"
    ? [{ kind: "lost" as const, at: record.silentSince + Timing.silentConfirmMs }]
    : []),
  ...(record.status === "running" && record.vm ? [{ kind: "deadline" as const, at: record.vm.deadlineAt }] : []),
  ...(record.status === "provisioning" && record.provision
    ? [{ kind: "provision-timeout" as const, at: record.provision.startedAt + Timing.provisionTimeoutMs }]
    : []),
  ...(record.finishing !== null && record.work !== "saved" && record.work !== "at_risk" && record.workDueAt !== null
    ? [{ kind: "work-report" as const, at: record.workDueAt }]
    : []),
  ...(record.status === "running" && record.finishing === null && record.turnStartedAt !== null
    ? [{ kind: "turn-timeout" as const, at: record.turnStartedAt + record.limits.maxTurnSeconds * 1000 }]
    : []),
  ...(record.status === "running" && record.lingerUntil !== null
    ? [{ kind: "linger" as const, at: record.lingerUntil }]
    : []),
];

const fire = (state: SessionState, kind: TimerKind, now: number): SessionState => {
  const { record } = state;
  switch (kind) {
    case "provision-timeout":
      return fail(state, "provision_timeout", "The sandbox did not start in time. Send a message to retry.", now);
    case "deadline":
      return stop(state, "session_timeout", now);
    case "turn-timeout":
      return stop(state, "turn_timeout", now);
    case "linger":
      return complete(patch(state, { lingerUntil: null }), now);
    case "lost":
      return fail(
        state,
        "vm_lost",
        `Lost contact with the sandbox. ${whereWorkIs(record)} Send a message to continue.`,
        now,
      );
    case "work-report":
      return settle(patch(announceRisk(state), { work: "at_risk" }), now);
    case "stop-timeout": {
      const stopping = record.stop;
      if (stopping === null || record.vm === null) return state;
      const risk = record.push && (record.work === "at_risk" || record.work === "pending");
      // The one exception to deleting at the end of the grace: work known to be nowhere else.
      return risk && record.vm.deadlineAt > now
        ? warn(
            patch(state, { riskAnnounced: true, stop: { ...stopping, graceUntil: record.vm.deadlineAt } }),
            `The work could neither be pushed nor stored. The VM is kept until its time limit. Stop again to delete it now.`,
          )
        : endStop(state, stopping.reason, now);
    }
  }
};

/** Fire every due timer. */
export const advance = (state: SessionState, now: number): SessionState => {
  const due = timers(state.record).find((timer) => timer.at <= now);
  if (due === undefined) return state;
  const next = fire(state, due.kind, now);
  return next === state ? state : advance(next, now);
};
