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
