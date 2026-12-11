/**
 * Wire protocol between the SessionDO (Cloudflare) and the runner inside the
 * Boat sandbox. The DO starts the runner with an HTTPS `POST /start`; the
 * runner then dials back over a WebSocket and streams `RunnerEvent`s up while
 * the DO pushes `ControlCommand`s down.
 */
import * as Schema from "effect/Schema";
import { AgentBundle, McpServerName } from "./Agent.ts";
import { CheckoutObservation, ModelObservation, RescueKind, SessionErrorCode } from "./Handoff.ts";

/**
 * The Claude credential. `oauth` is the owner's subscription token and lives
 * only in this request and the agent process's environment; `api_key` points
 * at the LLM proxy, whose key is the session bearer. `boat` asks the runner
 * to use the subscription injected by its Boat environment.
 */
export const AgentAuth = Schema.TaggedUnion({
  /** The Boat environment supplies the Claude subscription inside the VM. */
  boat: {},
  oauth: { token: Schema.RedactedFromValue(Schema.NonEmptyString) },
  api_key: {
    /** `https://…/llm/<sessionKey>` — Anthropic-compatible proxy. */
    baseUrl: Schema.String,
    key: Schema.RedactedFromValue(Schema.NonEmptyString),
  },
});
export type AgentAuth = typeof AgentAuth.Type;

/** One of the agent's MCP servers, reached through `/mcp/<sessionKey>/<server>` with the session bearer. */
export const McpEndpoint = Schema.Struct({ server: McpServerName, url: Schema.String });
export type McpEndpoint = typeof McpEndpoint.Type;

/** A finished turn from an earlier VM of the session, quoted to a fresh agent. */
export const TurnDigest = Schema.Struct({
  prompt: Schema.String,
  finalText: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  /** Epoch ms. */
  at: Schema.Int,
});
export type TurnDigest = typeof TurnDigest.Type;

export const StartRequest = Schema.Struct({
  sessionKey: Schema.String,
  /** `wss://…/vm/<sessionKey>/ws` — the runner's control channel. */
  controlUrl: Schema.String,
  /**
   * Session-scoped bearer. It authenticates the control channel AND is the
   * credential for the git, LLM and MCP proxies and the rescue upload. It is
   * never a real upstream key.
   */
  sessionToken: Schema.RedactedFromValue(Schema.NonEmptyString),
  repo: Schema.Struct({
    /** Clone URL pointing at the git proxy, not at github.com. */
    cloneUrl: Schema.String,
    baseBranch: Schema.String,
    branch: Schema.String,
    /** Where the repo lives in the image, if it was baked into the snapshot. */
    workdir: Schema.String,
    /**
     * Compare-and-swap base: the head `branch` must have on the remote before work starts. A different head is
     * refused (`work_target_moved`); a missing branch is refused (`unsupported_target`). Absent: no expectation.
     */
    expectedHead: Schema.optionalKey(Schema.NullOr(Schema.String)),
    /**
     * Read-only pin: after checkout the workdir must be at exactly this commit (the base branch's head), or nothing
     * starts (`work_target_moved`). Absent: no pin.
     */
    inspectHead: Schema.optionalKey(Schema.String),
  }),
  git: Schema.Struct({
    authorName: Schema.String,
    authorEmail: Schema.String,
    coAuthors: Schema.Array(Schema.String),
  }),
  agent: Schema.Struct({
    bundle: AgentBundle,
    auth: AgentAuth,
    prompt: Schema.String,
    /** Session-specific system prompt (repository, branch), after the bundle's instructions. */
    systemPromptAppend: Schema.String,
    /** Effective model (the bundle's, unless the deployment overrides it). */
    model: Schema.String,
    maxBudgetUsd: Schema.Number,
    maxTurns: Schema.Number,
  }),
  mcp: Schema.Array(McpEndpoint),
  /** Earlier turns, oldest first; empty for a session's first VM. */
  previousTurns: Schema.Array(TurnDigest),
  /** `PUT` target for work that cannot be pushed (session bearer). */
  rescueUrl: Schema.String,
  /** Push a dirty tree to the session branch this often; `null` disables it. */
  checkpointSeconds: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  /** Commands run once in the repo before the agent starts (e.g. `bun install`). */
  setupCommands: Schema.Array(Schema.String),
  /** Control-channel tuning chosen by the control plane (absent: runner defaults). */
  control: Schema.optionalKey(
    Schema.Struct({
      /** Heartbeat period; the runner treats ~2.5 periods without a frame from the control plane as a dead connection. */
      heartbeatSeconds: Schema.Number,
    }),
  ),
  /**
   * Runner events newer than the base protocol that this control plane decodes (e.g. `ModelObserved`). A runner sends
   * an optional event only when it is listed: an older control plane would refuse the frame.
   */
  accepts: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type StartRequest = typeof StartRequest.Type;

/**
 * The only way to put a `StartRequest` on the wire: `JSON.stringify` of the
 * decoded value prints `<redacted>` for its secrets.
 */
export const StartRequestJson = Schema.fromJsonString(StartRequest);

export const PushFailureReason = Schema.Literals([
  /** The git proxy's policy (or GitHub branch protection) refused it. Final. */
  "rejected",
  "non_fast_forward",
  "too_large",
  /** Network or 5xx; retried by the runner. */
  "unavailable",
  "unknown",
]);
export type PushFailureReason = typeof PushFailureReason.Type;

export const RateLimitStatus = Schema.Literals(["allowed", "allowed_warning", "rejected"]);
export type RateLimitStatus = typeof RateLimitStatus.Type;

export const RunnerEvent = Schema.TaggedUnion({
  Hello: { runnerVersion: Schema.String },
  Heartbeat: {},
  Thought: { text: Schema.String, ephemeral: Schema.Boolean },
  Action: {
    tool: Schema.String,
    parameter: Schema.String,
    result: Schema.optionalKey(Schema.String),
  },
  /** One agent turn finished (the agent is now waiting for input). */
  TurnCompleted: {
    text: Schema.String,
    isError: Schema.Boolean,
    costUsd: Schema.Number,
    numTurns: Schema.Number,
    /** Result validated against the bundle's `outputSchema`. */
    structured: Schema.optionalKey(Schema.Json),
    /** Why an error turn failed, when known. */
    code: Schema.optionalKey(SessionErrorCode),
    /** The models observed during the turn (absent from older runners). */
    models: Schema.optionalKey(ModelObservation),
    /** The checkout, read by the runner from git (absent from older runners). */
    inspected: Schema.optionalKey(CheckoutObservation),
  },
  /**
   * The models observed so far in the running turn (sent only when the control plane `accepts` it): on the CLI's
   * init report and on each new model of an assistant message. Never from configuration.
   */
  ModelObserved: { models: ModelObservation },
  /** A push started; the control plane extends its stop grace. */
  Pushing: { branch: Schema.String, attempt: Schema.Int },
  /** The runner committed and pushed the work of the last turn. */
  Pushed: {
    branch: Schema.String,
    headSha: Schema.String,
    commits: Schema.Number,
    /** True when changes remain that the push does not contain. */
    dirty: Schema.Boolean,
  },
  NothingToPush: {
    /** It looked: nothing on the VM is missing from the remote. */
    clean: Schema.optionalKey(Schema.Boolean),
  },
  /** A push attempt failed. `final`: the runner gives up and rescues. */
  PushFailed: {
    branch: Schema.String,
    reason: PushFailureReason,
    message: Schema.String,
    attempt: Schema.Int,
    final: Schema.Boolean,
  },
  /** The unpushed work is stored under `key` in the rescue store. */
  RescueUploaded: {
    kind: RescueKind,
    key: Schema.String,
    bytes: Schema.Int,
    headSha: Schema.NullOr(Schema.String),
  },
  RescueFailed: { message: Schema.String },
  /** A periodic work-in-progress push. */
  Checkpoint: { branch: Schema.String, headSha: Schema.String },
  /** Running totals for this VM, between turns too. */
  Usage: { costUsd: Schema.Number, numTurns: Schema.Number },
  RateLimited: {
    status: RateLimitStatus,
    /** The SDK's window name, e.g. `five_hour`. */
    limitType: Schema.optionalKey(Schema.String),
    /** Epoch ms. */
    resetsAt: Schema.optionalKey(Schema.Int),
    usingOverage: Schema.Boolean,
  },
  Failed: { message: Schema.String, code: Schema.optionalKey(SessionErrorCode) },
});
export type RunnerEvent = typeof RunnerEvent.Type;

export const ControlCommand = Schema.TaggedUnion({
  Prompt: { text: Schema.String },
  Stop: {},
});
export type ControlCommand = typeof ControlCommand.Type;

export const RunnerEventJson = Schema.fromJsonString(RunnerEvent);
export const ControlCommandJson = Schema.fromJsonString(ControlCommand);

/**
 * Reliable delivery on the control channel (both directions). Every frame is
 * the JSON of a `RunnerEvent` / `ControlCommand` plus optional transport
 * fields, which the event/command codecs ignore:
 *
 * - `seq`: per-sender sequence number of a frame that must arrive exactly
 *   once (runner events except `Heartbeat`; DO commands). The sender keeps it
 *   until acknowledged and resends it after a reconnect; the receiver drops
 *   any `seq` it has already processed.
 * - `ack`: the highest `seq` the sender has processed from the other side.
 *
 * The DO answers every runner frame with an `Ack` frame (`{"_tag":"Ack","ack":n}`),
 * which also serves as the runner's liveness signal; the runner acknowledges
 * commands on its heartbeats (and right after receiving one).
 */
export const FrameMeta = Schema.Struct({
  seq: Schema.optionalKey(Schema.Number),
  ack: Schema.optionalKey(Schema.Number),
  _tag: Schema.optionalKey(Schema.String),
});
export type FrameMeta = typeof FrameMeta.Type;
export const FrameMetaJson = Schema.fromJsonString(FrameMeta);
/** Tag of the transport-only acknowledgement frame sent by the DO. */
export const ACK_TAG = "Ack";
