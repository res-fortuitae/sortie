/**
 * The agent seam. The runner only talks to an `AgentRunner`; Claude (via the
 * Claude Agent SDK, see `ClaudeRunner.ts`) is one implementation, and another
 * agent (e.g. opencode) can replace it by providing a different Layer.
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

/** Normalized, agent-agnostic events. They map 1:1 onto `RunnerEvent`s. */
export type AgentEvent =
  | {
      readonly _tag: "Thought";
      readonly text: string;
      /** `true` for reasoning/thinking that need not be persisted by the source app. */
      readonly ephemeral: boolean;
    }
  | {
      readonly _tag: "Action";
      readonly tool: string;
      /** A short human summary of the tool input (command, path, pattern…). */
      readonly parameter: string;
      /** Present once the tool finished (truncated). */
      readonly result?: string;
    }
  | {
      readonly _tag: "TurnCompleted";
      readonly text: string;
      readonly isError: boolean;
      /** Running total for the whole session (not per turn). */
      readonly costUsd: number;
      readonly numTurns: number;
    }
  | { readonly _tag: "Failed"; readonly message: string };

export const AgentEvent = {
  thought: (text: string, ephemeral: boolean): AgentEvent => ({ _tag: "Thought", text, ephemeral }),
  action: (tool: string, parameter: string, result?: string): AgentEvent =>
    result === undefined
      ? { _tag: "Action", tool, parameter }
      : { _tag: "Action", tool, parameter, result },
  turnCompleted: (fields: {
    readonly text: string;
    readonly isError: boolean;
    readonly costUsd: number;
    readonly numTurns: number;
  }): AgentEvent => ({ _tag: "TurnCompleted", ...fields }),
  failed: (message: string): AgentEvent => ({ _tag: "Failed", message }),
} as const;

export class AgentError extends Data.TaggedError("AgentError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface AgentStartOptions {
  /** The first user prompt. */
  readonly prompt: string;
  /** Working directory (the repository checkout). */
  readonly cwd: string;
  readonly model: string;
  /** Appended to the agent's default system prompt. */
  readonly systemPromptAppend: string;
  /** Anthropic-compatible base URL (the control plane's LLM proxy). */
  readonly llmBaseUrl: string;
  /** Credential for `llmBaseUrl` (the session token — never a real key). */
  readonly apiKey: string;
  readonly maxBudgetUsd: number;
  readonly maxTurns: number;
  /** Extra environment for the agent process (merged over `process.env`). */
  readonly env?: Readonly<Record<string, string>>;
}

export interface AgentSessionHandle {
  /**
   * Every event of the session, across all turns. The stream ends when the
   * session is closed (or the agent process exits).
   */
  readonly events: Stream.Stream<AgentEvent, AgentError>;
  /** Push a follow-up user message into the running session. */
  readonly prompt: (text: string) => Effect.Effect<void>;
  /** Interrupt the current turn (the session stays open for more prompts). */
  readonly interrupt: Effect.Effect<void>;
  /** End the session: no more input, the agent process shuts down. */
  readonly close: Effect.Effect<void>;
}

export class AgentRunner extends Context.Service<
  AgentRunner,
  {
    /** Start a session. Closed automatically when the scope closes. */
    readonly start: (
      options: AgentStartOptions,
    ) => Effect.Effect<AgentSessionHandle, AgentError, Scope.Scope>;
  }
>()("@sortie/runner/AgentRunner") {}
