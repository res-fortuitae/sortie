/**
 * Wire protocol between the SessionDO (Cloudflare) and the runner inside the
 * MicroVM (AWS). The DO starts the runner with an HTTPS `POST /start`; the
 * runner then dials back over a WebSocket and streams `RunnerEvent`s up while
 * the DO pushes `ControlCommand`s down.
 */
import * as Schema from "effect/Schema";

export const StartRequest = Schema.Struct({
  sessionKey: Schema.String,
  /** `wss://…/vm/<sessionKey>/ws` — the runner's control channel. */
  controlUrl: Schema.String,
  /**
   * Session-scoped bearer. It authenticates the control channel AND is the
   * credential for the git and LLM proxies. It is never a real upstream key.
   */
  sessionToken: Schema.String,
  repo: Schema.Struct({
    /** Clone URL pointing at the git proxy, not at github.com. */
    cloneUrl: Schema.String,
    baseBranch: Schema.String,
    branch: Schema.String,
    /** Where the repo lives in the image, if it was baked into the snapshot. */
    workdir: Schema.String,
  }),
  git: Schema.Struct({
    authorName: Schema.String,
    authorEmail: Schema.String,
    coAuthors: Schema.Array(Schema.String),
  }),
  agent: Schema.Struct({
    prompt: Schema.String,
    systemPromptAppend: Schema.String,
    model: Schema.String,
    /** `https://…/llm/<sessionKey>` — Anthropic-compatible proxy. */
    llmBaseUrl: Schema.String,
    maxBudgetUsd: Schema.Number,
    maxTurns: Schema.Number,
  }),
  /** Commands run once in the repo before the agent starts (e.g. `bun install`). */
  setupCommands: Schema.Array(Schema.String),
  /** Control-channel tuning chosen by the control plane (absent: runner defaults). */
  control: Schema.optionalKey(
    Schema.Struct({
      /** Heartbeat period; the runner treats ~2.5 periods without a frame from the control plane as a dead connection. */
      heartbeatSeconds: Schema.Number,
    }),
  ),
});
export type StartRequest = typeof StartRequest.Type;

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
  },
  /** The runner committed and pushed the work of the last turn. */
  Pushed: {
    branch: Schema.String,
    headSha: Schema.String,
    commits: Schema.Number,
  },
  NothingToPush: {},
  Failed: { message: Schema.String },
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
