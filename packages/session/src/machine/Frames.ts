/** What the runner reports. */
import type { RunnerEvent } from "@sortie/core";
import { Timing, usageWindowMs } from "../Limits.ts";
import { clamp } from "../Prompt.ts";
import { LIVE, MAX_TEXT_CHARS, type SessionState } from "../Record.ts";
import { endStop, fail, stop } from "./Ending.ts";
import { emit, patch, warn } from "./State.ts";
import { announceRisk, finishTurn, settle, workKnown } from "./Turns.ts";
import { started } from "./Vm.ts";

export interface Frame {
  readonly event: RunnerEvent;
  readonly seq?: number | undefined;
  readonly ack?: number | undefined;
}

/** Cumulative per VM; a lower value is a fresh running total. */
const accrue = (total: number, last: number, reported: number): readonly [total: number, last: number] => {
  const value = Number.isFinite(reported) ? Math.max(0, reported) : 0;
  return [total + (value >= last ? value - last : value), value];
};

const usage = (state: SessionState, costUsd: number, numTurns: number): SessionState => {
  const [cost, vmCost] = accrue(state.record.costUsd, state.record.vmCostUsd, costUsd);
  const [turns, vmTurns] = accrue(state.record.turns, state.record.vmTurns, Math.round(numTurns));
  return patch(state, { costUsd: cost, vmCostUsd: vmCost, turns, vmTurns });
};

const cooldownUntil = (resetsAt: number | undefined, limitType: string | undefined, now: number): number =>
  resetsAt !== undefined && resetsAt > now
    ? Math.min(resetsAt, now + usageWindowMs(limitType))
    : now + Timing.cooldownDefaultMs;

/**
 * A label safe to show anyone: the tool's name, and for a shell command only its first word (no arguments, paths,
 * values or output). Anything that does not look like a plain name is shown as the tool alone.
 */
export const activityLabel = (tool: string, parameter: string): string => {
  const name = /^[\w.:-]{1,64}$/.test(tool) ? tool : "tool";
  if (name !== "Bash" && name !== "setup") return name;
  const word = parameter.trim().split(/\s+/)[0]?.split("/").at(-1) ?? "";
  return /^[\w.+-]{1,40}$/.test(word) && !/[=]/.test(word) ? `${name}: ${word}` : name;
};

const onEvent = (state: SessionState, event: RunnerEvent, now: number): SessionState => {
  const { record } = state;
  switch (event._tag) {
    case "Hello":
      return record.status === "provisioning" ? started(state, now) : state;
    case "Heartbeat":
      return state;
    case "ModelObserved":
      // Live, for whoever watches the running turn; the turn's own report replaces it when it ends.
      return record.status === "running" || record.status === "stopping" ? patch(state, { liveModels: event.models }) : state;
    case "Thought":
      return emit(state, { _tag: "Thought", text: clamp(event.text, MAX_TEXT_CHARS), ephemeral: event.ephemeral });
    case "Action":
      return emit(patch(state, { activity: event.result === undefined ? { label: activityLabel(event.tool, event.parameter), startedAt: now } : null }), {
        _tag: "Action",
        tool: event.tool,
        parameter: clamp(event.parameter, MAX_TEXT_CHARS),
        ...(event.result === undefined ? {} : { result: clamp(event.result, MAX_TEXT_CHARS) }),
      });
    case "Usage": {
      const counted = usage(state, event.costUsd, event.numTurns);
      return record.status === "running" &&
        record.finishing === null &&
        record.openPrompts.length > 0 &&
        counted.record.costUsd >= record.limits.maxBudgetUsd
        ? stop(counted, "budget_exhausted", now)
        : counted;
    }
    case "Pushing":
      return record.stop === null
        ? state
        : patch(state, {
            stop: {
              ...record.stop,
              graceUntil: Math.max(
                record.stop.graceUntil,
                Math.min(now + Timing.stopGraceMs, record.stop.requestedAt + Timing.stopGraceMaxMs),
              ),
            },
          });
    case "Pushed": {
      const due = record.openPullRequest && record.pullRequest === null && event.commits > 0;
      const limitedUntil = record.pull.limitedUntil ?? 0;
      const limit = limitedUntil > now ? { nextAt: limitedUntil, limitedUntil } : { nextAt: now };
      const pushed = patch(state, {
        headSha: event.headSha,
        commits: event.commits,
        pushed: true,
        work: "saved",
        rescue: null,
        rescueFailed: false,
        ...(due ? { pull: { state: "due" as const, attempts: 0, ...limit } } : {}),
      });
      // A rescue may follow, and may not hold it either.
      return event.dirty ? warn(pushed, "Some changes may not be part of the push: git could not commit or check them.") : pushed;
    }
    case "Checkpoint":
      return patch(state, { headSha: event.headSha, pushed: true });
    case "NothingToPush":
      // Vouches for work an earlier push or rescue failed to save only if nothing is left of it.
      return record.work === "none" || (record.work === "at_risk" && event.clean === true)
        ? patch(state, { work: "saved", rescueFailed: false })
        : state;
    case "PushFailed":
      return event.final
        ? warn(
            patch(state, { work: "pending", rescue: null, rescueFailed: false }),
            `The push to \`${event.branch}\` failed: ${clamp(event.message, 500)}`,
          )
        : state;
    case "RescueUploaded":
      return event.key.startsWith(`rescue/${record.key}/`)
        ? patch(state, {
            work: record.rescueFailed ? record.work : "saved",
            // The commits matter more than the uncommitted rest.
            rescue:
              record.rescue?.kind === "git-bundle" && event.kind === "patch"
                ? record.rescue
                : { kind: event.kind, key: event.key, bytes: event.bytes, headSha: event.headSha },
            headSha: event.headSha ?? record.headSha,
            // Stored besides a push, or instead of one.
            pushed: record.work === "saved" && record.pushed,
          })
        : patch(state, { work: "at_risk" });
    case "RescueFailed":
      return patch(state, { work: "at_risk", rescueFailed: true });
    case "RateLimited": {
      if (event.status === "allowed" && !event.usingOverage) return state;
      const refused = event.status === "rejected" || event.usingOverage;
      const until = cooldownUntil(event.resetsAt, event.limitType, now);
      const told = emit(state, {
        _tag: "RateLimited",
        text: refused ? "Claude's usage limit was reached." : "Claude's usage limit is close.",
        resetsAt: event.resetsAt ?? null,
      });
      if (!refused) return told;
      // Paid overage is refused too: it is the owner's money.
      const cooling = patch(told, { cooldownDue: { until, reason: clamp(event.limitType ?? "usage limit", 64) } });
      return record.status === "running" ? stop(cooling, "rate_limited", now) : cooling;
    }
    case "TurnCompleted": {
      const counted = usage(state, event.costUsd, event.numTurns);
      const limited = event.isError && event.code === "rate_limited" && record.cooldownDue === null;
      return patch(counted, {
        finishing: {
          text: clamp(event.text, MAX_TEXT_CHARS),
          isError: event.isError,
          code: event.code ?? null,
          structured: event.structured ?? null,
          ...(event.models === undefined ? {} : { models: event.models }),
        },
        activity: null,
        liveModels: null,
        ...(event.models === undefined ? {} : { models: event.models }),
        ...(event.inspected === undefined ? {} : { inspected: event.inspected }),
        work: record.push ? record.work : "saved",
        workDueAt: now + Timing.workReportMs,
        ...(limited ? { cooldownDue: { until: cooldownUntil(undefined, undefined, now), reason: "usage limit" } } : {}),
      });
    }
    case "Failed": {
      const { work } = record;
      const message = `The sandbox failed: ${clamp(event.message, 500)}`;
      // The runner is done; only a VM whose work was explicitly not saved is kept.
      if (record.push && (work === "at_risk" || work === "pending") && record.vm !== null) {
        return patch(announceRisk(patch(state, { runnerDead: true })), {
          finishing: null,
          openPrompts: [],
          turnStartedAt: null,
          work: "at_risk",
          summary: message,
        });
      }
      // It reported what it could save; with nothing reported, nothing had run.
      const settled = patch(state, { work: "saved" });
      if (record.stop !== null) return endStop(settled, record.stop.reason, now);
      return fail(settled, event.code ?? "runner_failed", message, now);
    }
  }
};

/** Frames that say nothing about which turn is running. */
const PASSIVE: ReadonlySet<RunnerEvent["_tag"]> = new Set(["Hello", "Heartbeat", "Usage", "RateLimited", "Pushing", "ModelObserved"]);

/** A frame from the current runner. Repeats only refresh its liveness. */
export const frame = (state: SessionState, { event, seq, ack }: Frame, now: number): SessionState => {
  const { record } = state;
  if (!LIVE.has(record.status) || record.vm === null) return state;
  const alive = patch(state, {
    lastFrameAt: now,
    silentSince: null,
    commands: ack === undefined ? record.commands : record.commands.filter((entry) => entry.seq > ack),
  });
  if (seq !== undefined && seq <= record.runnerSeq) return alive;
  const fresh = patch(alive, seq === undefined ? {} : { runnerSeq: seq });
  // A report of the next turn: the previous one, waiting only for its pull request, is over.
  const earlier =
    record.status === "running" && record.finishing !== null && workKnown(record) && !PASSIVE.has(event._tag)
      ? finishTurn(fresh, now)
      : fresh;
  return LIVE.has(earlier.record.status) ? settle(onEvent(earlier, event, now), now) : earlier;
};

/** The runner (re)connected. */
export const connected = (state: SessionState, now: number): SessionState =>
  LIVE.has(state.record.status) ? patch(state, { lastFrameAt: now, silentSince: null }) : state;
