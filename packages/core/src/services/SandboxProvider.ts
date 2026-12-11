/**
 * Ephemeral VMs: create one, run the runner in it, delete it for good. There
 * is no stop, resume or snapshot of a session VM.
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { StartRequest } from "../Protocol.ts";
import type { SessionKey } from "../SessionKey.ts";

export const SandboxId = Schema.NonEmptyString.pipe(Schema.brand("SandboxId"));
export type SandboxId = typeof SandboxId.Type;

/**
 * `gone`: deleted, or stopped (session VMs keep no disk, so a stop is final;
 * the sandbox object may still need deleting). `failed`: will never be ready.
 */
export const SandboxState = Schema.Literals(["starting", "ready", "failed", "gone"]);
export type SandboxState = typeof SandboxState.Type;

export const Sandbox = Schema.Struct({
  sandboxId: SandboxId,
  state: SandboxState,
  environmentId: Schema.NullOr(Schema.String),
  sessionKey: Schema.NullOr(Schema.String),
  /** Epoch ms; `null` when the provider does not say. */
  createdAt: Schema.NullOr(Schema.Int),
  /** Why it failed or stopped, when known. */
  reason: Schema.NullOr(Schema.String),
});
export type Sandbox = typeof Sandbox.Type;

export interface CreateSandbox {
  /** Same key + same options return the same sandbox (for 24 h). `<sessionKey>:<provision>`. */
  readonly idempotencyKey: string;
  readonly sessionKey: SessionKey;
  readonly environmentId: string;
  /** The provider ends the VM after this long whatever happens (the backstop). */
  readonly autoStopSeconds: number;
  /** Receive model credentials from the explicitly configured Boat environment. */
  readonly boatCredentials?: boolean;
}

/** An accepted, irreversible deletion. `operationId: null`: there was nothing left to delete. */
export const SandboxDeletion = Schema.Struct({
  sandboxId: SandboxId,
  operationId: Schema.NullOr(Schema.String),
});
export type SandboxDeletion = typeof SandboxDeletion.Type;

/** `blocked`: the provider keeps data other objects still read. */
export const DeletionStatus = Schema.Literals(["pending", "blocked", "completed"]);
export type DeletionStatus = typeof DeletionStatus.Type;

/** Start rate limit. Retry after the hint. */
export class SandboxRateLimited extends Schema.TaggedError<SandboxRateLimited>()("SandboxRateLimited", {
  message: Schema.String,
  retryAfterMs: Schema.NullOr(Schema.Finite),
}) {}

/**
 * The provider's hourly VM start allowance is used up (Boat: "You used all 60 sandbox starts included in the last
 * hour. … New ones can start again at 21:26 UTC."). Nothing was created; starts come back at a known time.
 */
export class SandboxStartLimited extends Schema.TaggedError<SandboxStartLimited>()("SandboxStartLimited", {
  message: Schema.String,
}) {}

/** The shared cooldown every session waits on while the provider's VM start allowance is used up. */
export const START_LIMIT_COOLDOWN = "boat-starts";

/**
 * When the provider's VM starts come back: the "start again at HH:MM UTC" time in its message, as the next such time
 * after `now`, plus a margin so the first start lands after the reset; the next full hour when the message does not
 * say.
 */
export const startLimitResetAt = (message: string, now: number): number => {
  const MARGIN = 30_000;
  const HOUR = 3_600_000;
  const match = /again at\s+(\d{1,2}):(\d{2})\s*UTC/i.exec(message);
  if (match === null) return Math.ceil((now + 1) / HOUR) * HOUR + MARGIN;
  const day = new Date(now);
  let at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), Number(match[1]), Number(match[2]));
  if (at <= now - MARGIN) at += 24 * HOUR;
  return at + MARGIN;
};

/** No machine is ready right now. Nothing was created; retry. */
export class SandboxNoCapacity extends Schema.TaggedError<SandboxNoCapacity>()("SandboxNoCapacity", {
  message: Schema.String,
}) {}

/** The plan, quota, key or request does not allow it. Never retried. */
export class SandboxRejected extends Schema.TaggedError<SandboxRejected>()("SandboxRejected", {
  message: Schema.String,
}) {}

/** Network or provider failure. Retry with the same idempotency key. */
export class SandboxUnavailable extends Schema.TaggedError<SandboxUnavailable>()("SandboxUnavailable", {
  operation: Schema.String,
  message: Schema.String,
}) {}

export class UnknownEnvironment extends Schema.TaggedError<UnknownEnvironment>()("UnknownEnvironment", {
  environmentId: Schema.String,
}) {}

/** Deleted, or never existed. */
export class SandboxNotFound extends Schema.TaggedError<SandboxNotFound>()("SandboxNotFound", {
  sandboxId: Schema.String,
}) {}

/** Still booting, or the runner's port is not up yet. Retry. */
export class SandboxNotReady extends Schema.TaggedError<SandboxNotReady>()("SandboxNotReady", {
  sandboxId: Schema.String,
  message: Schema.String,
}) {}

/** The runner refused the request. Never retried. */
export class RunnerRejected extends Schema.TaggedError<RunnerRejected>()("RunnerRejected", {
  status: Schema.Int,
  message: Schema.String,
}) {}

export type CreateSandboxError =
  | SandboxRateLimited
  | SandboxStartLimited
  | SandboxNoCapacity
  | SandboxRejected
  | SandboxUnavailable
  | UnknownEnvironment;

export type StartRunnerError =
  | SandboxNotFound
  | SandboxNotReady
  | SandboxRejected
  | SandboxUnavailable
  | RunnerRejected
  | UnknownEnvironment;

const RETRYABLE: ReadonlySet<string> = new Set([
  "SandboxRateLimited",
  "SandboxStartLimited",
  "SandboxNoCapacity",
  "SandboxUnavailable",
  "SandboxNotReady",
]);
export const isRetryableSandboxError = (error: CreateSandboxError | StartRunnerError): boolean =>
  RETRYABLE.has(error._tag);

/** What a runner is started with, and where its session expects it. */
export interface StartRunner {
  readonly sandboxId: SandboxId;
  readonly environmentId: string;
  readonly request: StartRequest;
}

export class SandboxProvider extends Context.Service<
  SandboxProvider,
  {
    readonly create: (options: CreateSandbox) => Effect.Effect<Sandbox, CreateSandboxError>;
    readonly get: (sandboxId: SandboxId) => Effect.Effect<Sandbox, SandboxNotFound | SandboxUnavailable>;
    /** One attempt to start the runner and hand it `request`; a repeat after success succeeds. */
    readonly startRunner: (options: StartRunner) => Effect.Effect<void, StartRunnerError>;
    /** Delete permanently. Deleting a deleted sandbox succeeds. */
    readonly terminate: (sandboxId: SandboxId) => Effect.Effect<SandboxDeletion, SandboxRejected | SandboxUnavailable>;
    readonly deletionStatus: (deletion: SandboxDeletion) => Effect.Effect<DeletionStatus, SandboxUnavailable>;
    /** Every sandbox this deployment created, of all environments and all pages. */
    readonly list: Effect.Effect<ReadonlyArray<Sandbox>, SandboxUnavailable>;
  }
>()("@sortie/core/SandboxProvider") {}
