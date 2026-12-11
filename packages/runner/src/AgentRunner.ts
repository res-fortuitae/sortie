/**
 * The agent seam. The session only talks to an `AgentRunner`; Claude (see
 * `ClaudeRunner.ts`) is one implementation.
 */
import {
  type AgentAuth,
  type AgentBundle,
  type McpEndpoint,
  type ModelObservation,
  type RateLimitStatus,
  type SessionErrorCode,
  SessionErrorCode as SessionErrorCodeSchema,
} from "@sortie/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export interface TurnEnded {
  readonly text: string;
  readonly isError: boolean;
  /** Running totals of the agent session. */
  readonly costUsd: number;
  readonly numTurns: number;
  readonly structured?: Schema.Json;
  readonly code?: SessionErrorCode;
  /** The models observed during the turn, from the SDK's own messages; never from configuration. */
  readonly models?: ModelObservation;
}

export interface AgentRateLimit {
  readonly status: RateLimitStatus;
  readonly limitType?: string;
  /** Epoch ms. */
  readonly resetsAt?: number;
  /** Usage is being paid for beyond the plan. */
  readonly usingOverage: boolean;
}

/** Normalized, agent-agnostic events. */
export type AgentEvent =
  | { readonly _tag: "Thought"; readonly text: string; readonly ephemeral: boolean }
  | { readonly _tag: "Action"; readonly tool: string; readonly parameter: string; readonly result?: string }
  | { readonly _tag: "Usage"; readonly costUsd: number; readonly numTurns: number }
  | ({ readonly _tag: "RateLimit" } & AgentRateLimit)
  /** A model was observed in the running turn (the CLI's init report, or a new model of an assistant message). */
  | { readonly _tag: "ModelsObserved"; readonly models: ModelObservation }
  | ({ readonly _tag: "TurnEnded" } & TurnEnded);

/** The agent would not use the credential the session was given. Nothing may run. */
export class AgentAuthMismatch extends Schema.TaggedError<AgentAuthMismatch>()("AgentAuthMismatch", {
  message: Schema.String,
}) {}

export class AgentFailure extends Schema.TaggedError<AgentFailure>()("AgentFailure", {
  message: Schema.String,
  code: Schema.optionalKey(SessionErrorCodeSchema),
}) {}

export type AgentError = AgentAuthMismatch | AgentFailure;

export interface AgentStartOptions {
  readonly bundle: AgentBundle;
  readonly auth: AgentAuth;
  readonly model: string;
  /** The repository checkout. */
  readonly cwd: string;
  readonly systemPromptAppend: string;
  /** Text of the repository's own notes, to be quoted as untrusted. */
  readonly repoNotes: string | null;
  readonly mcp: ReadonlyArray<McpEndpoint>;
  /** Bearer of the MCP endpoints. */
  readonly sessionToken: Redacted.Redacted<string>;
  readonly maxBudgetUsd: number;
  readonly maxTurns: number;
}

export interface AgentSessionHandle {
  /** Every event of the session across its turns; ends when the agent exits. */
  readonly events: Stream.Stream<AgentEvent, AgentError>;
  /** Start a turn. Each prompt is answered by one `TurnEnded`. */
  readonly prompt: (text: string) => Effect.Effect<void>;
  /** Interrupt the current turn; the session stays open. */
  readonly interrupt: Effect.Effect<void>;
}

export class AgentRunner extends Context.Service<
  AgentRunner,
  {
    /** Start a session; the agent process ends with the scope. */
    readonly start: (
      options: AgentStartOptions,
    ) => Effect.Effect<AgentSessionHandle, AgentError, Scope.Scope>;
  }
>()("@sortie/runner/AgentRunner") {}
