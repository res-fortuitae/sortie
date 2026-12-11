/** Effective limits of one session and the fixed timings of the engine. */
import { type AgentLimits, Limits } from "@sortie/core";
import * as Schema from "effect/Schema";

export const EffectiveLimits = Schema.Struct({
  maxSessionSeconds: Schema.Int,
  maxTurnSeconds: Schema.Int,
  lingerSeconds: Schema.Int,
  checkpointSeconds: Schema.Int,
  maxBudgetUsd: Schema.Finite,
  maxTurns: Schema.Int,
});
export type EffectiveLimits = typeof EffectiveLimits.Type;

/** An environment's own caps. */
export interface EnvironmentCaps {
  readonly maxSessionSeconds?: number;
  readonly maxBudgetUsd?: number;
  readonly maxTurns?: number;
}

/** Every layer can only lower a limit: agent, environment, deployment, fixed maximum. */
export const effectiveLimits = (
  agent: AgentLimits,
  environment: EnvironmentCaps = {},
  deploymentMaxSessionSeconds?: number,
): EffectiveLimits => {
  const least = (...values: ReadonlyArray<number | undefined>) =>
    Math.min(...values.filter((value) => value !== undefined && value > 0).map(Number));
  const maxSessionSeconds = least(
    agent.maxSessionSeconds,
    environment.maxSessionSeconds,
    deploymentMaxSessionSeconds,
    Limits.maxSessionSeconds,
  );
  return {
    maxSessionSeconds,
    maxTurnSeconds: least(agent.maxTurnSeconds, Limits.maxTurnSeconds, maxSessionSeconds),
    lingerSeconds: Math.min(agent.lingerSeconds ?? 0, maxSessionSeconds),
    checkpointSeconds: agent.checkpointSeconds ?? Limits.checkpointSeconds,
    maxBudgetUsd: least(agent.maxBudgetUsd, environment.maxBudgetUsd, Limits.maxBudgetUsd),
    maxTurns: least(agent.maxTurns, environment.maxTurns, Limits.maxTurns),
  };
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;

export const Timing = {
  heartbeatSeconds: 20,
  provisionTimeoutMs: Limits.provisionTimeoutSeconds * SECOND,
  maxCreateAttempts: 8,
  createBackoffMs: [2 * SECOND, 5 * SECOND, 10 * SECOND, 20 * SECOND, 40 * SECOND],
  pollMs: 2 * SECOND,
  /** No frame for this long: look at the VM. */
  silentMs: 2 * MINUTE,
  /** The VM looks alive but stays silent this much longer: it is lost. */
  silentConfirmMs: MINUTE,
  stopGraceMs: MINUTE,
  /** The most a stop waits while the runner keeps pushing. */
  stopGraceMaxMs: 5 * MINUTE,
  /** A finished turn whose push was never reported is at risk after this. */
  workReportMs: 5 * MINUTE,
  /** Boat's `autoStop` beyond the deadline: always after the longest stop. */
  autoStopGraceSeconds: 7 * 60,
  slotRetryMs: 15 * SECOND,
  /** How long admission waits for another session to give a branch's write lease back. */
  leaseWaitMs: 20 * MINUTE,
  storeRetryMs: 10 * SECOND,
  /** A waiting session looks again this often, so a cleared cooldown is noticed. */
  cooldownPollMs: 15 * MINUTE,
  /** A refusal that names no (credible) reset time. */
  cooldownDefaultMs: 30 * MINUTE,
  terminateBackoffMs: [5 * SECOND, 15 * SECOND, MINUTE, 5 * MINUTE],
  verifyBackoffMs: [15 * SECOND, MINUTE, 5 * MINUTE, 30 * MINUTE],
  pullBackoffMs: [10 * SECOND, MINUTE, 5 * MINUTE],
  maxPullAttempts: 4,
  /** A finished session is forgotten after this. */
  retentionMs: 30 * 24 * 60 * MINUTE,
  crashRetryMs: 30 * SECOND,
  tokenWarningMs: 30 * 24 * 60 * MINUTE,
} as const;

const HOUR = 60 * MINUTE;

/** A VM's word is not taken for longer than the usage window it names. */
export const usageWindowMs = (limitType: string | undefined): number =>
  limitType?.startsWith("seven_day") ? 7 * 24 * HOUR : 5 * HOUR;

/** The delay before attempt `attempt + 1`; the last one repeats. */
export const backoff = (delays: ReadonlyArray<number>, attempt: number): number =>
  delays[Math.min(Math.max(0, attempt), delays.length - 1)] ?? 0;

export const autoStopSeconds = (limits: Pick<EffectiveLimits, "maxSessionSeconds">): number =>
  limits.maxSessionSeconds + Timing.autoStopGraceSeconds;

/** `4h`, `1h 30m`, `1m 30s`, `45s`. */
export const formatDuration = (seconds: number): string => {
  const total = Math.max(0, Math.round(seconds));
  const parts = [
    [Math.floor(total / 3600), "h"],
    [Math.floor((total % 3600) / 60), "m"],
    [total % 60, "s"],
  ] as const;
  const [first, second] = parts.filter(([value]) => value > 0);
  if (first === undefined) return "0s";
  return second === undefined || total >= 3600 && second[1] === "s" ? first.join("") : `${first.join("")} ${second.join("")}`;
};
