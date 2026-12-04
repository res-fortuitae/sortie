/**
 * Named agents: the declared spec and the compiled, JSON-serialisable bundle
 * that travels from the control plane to the runner in `StartRequest`.
 *
 * Agents are declared in the `agents/` workspace (`@sortie/agents`); nothing
 * here knows how they are stored.
 */
import * as Schema from "effect/Schema";

const pattern = (regex: RegExp) => Schema.String.check(Schema.isPattern(regex));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const PositiveNumber = Schema.Finite.check(Schema.isGreaterThan(0));

/** The public name of an agent, e.g. `reviewer`. */
export const AgentName = pattern(/^[a-z][a-z0-9-]{1,31}$/).pipe(Schema.brand("AgentName"));
export type AgentName = typeof AgentName.Type;

/** Claude model: an alias (drifts with releases) or a pinned `claude-…` id. */
export const ModelId = Schema.Union([
  Schema.Literals(["fable", "opus", "sonnet", "haiku", "sonnet[1m]", "opus[1m]"]),
  pattern(/^claude-[a-z0-9.-]+$/),
]);
export type ModelId = typeof ModelId.Type;

export const Effort = Schema.Literals(["low", "medium", "high", "xhigh", "max"]);
export type Effort = typeof Effort.Type;

/** Built-in Claude Code tools an agent may be granted (`Skill` follows from `skills`). */
export const BuiltinTool = Schema.Literals([
  "Read",
  "Glob",
  "Grep",
  "Edit",
  "Write",
  "NotebookEdit",
  "Bash",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "Agent",
]);
export type BuiltinTool = typeof BuiltinTool.Type;

/** A permission rule: `Read`, `Bash(git diff *)`. MCP tools are granted through `mcp`, never here. */
const ToolRule = pattern(/^[A-Z][A-Za-z]*(\(.+\))?$/);

export const McpServerName = pattern(/^[a-z][a-z0-9-]{0,31}$/).pipe(Schema.brand("McpServerName"));
export type McpServerName = typeof McpServerName.Type;

/** Claude credentials: owner's stored subscription, API proxy, or the Boat environment's subscription. */
export const AgentAuthMode = Schema.Literals(["subscription", "api_key", "boat"]);
export type AgentAuthMode = typeof AgentAuthMode.Type;

export const AgentSubagent = Schema.Struct({
  description: Schema.NonEmptyString,
  instructions: Schema.NonEmptyString,
  /** Required: the SDK lets a subagent without `tools` inherit every parent tool. */
  tools: Schema.NonEmptyArray(BuiltinTool),
  model: Schema.optionalKey(Schema.Union([ModelId, Schema.Literal("inherit")])),
  maxTurns: Schema.optionalKey(PositiveInt),
});
export type AgentSubagent = typeof AgentSubagent.Type;

/** Caps on one session; the environment's and deployment's own caps can only lower them further. */
export const AgentLimits = Schema.Struct({
  maxTurns: Schema.optionalKey(PositiveInt),
  /** A runaway guard on the SDK's price estimate; a subscription is not billed per dollar. */
  maxBudgetUsd: Schema.optionalKey(PositiveNumber),
  maxSessionSeconds: Schema.optionalKey(PositiveInt),
  /** A turn that has not completed after this long is stopped. */
  maxTurnSeconds: Schema.optionalKey(PositiveInt),
  /** How long the VM waits for a follow-up after a turn before it is deleted. Default 0. */
  lingerSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  checkpointSeconds: Schema.optionalKey(PositiveInt),
});
export type AgentLimits = typeof AgentLimits.Type;

export const AgentSpec = Schema.Struct({
  name: AgentName,
  description: Schema.NonEmptyString,
  /** Exactly one environment id (image + repository + machine). */
  environment: Schema.NonEmptyString,
  model: ModelId,
  effort: Schema.optionalKey(Effort),
  auth: AgentAuthMode,
  tools: Schema.Struct({
    /** What exists for the model (SDK `tools`). */
    builtin: Schema.NonEmptyArray(BuiltinTool),
    /** What may run unprompted (SDK `allowedTools`). */
    allow: Schema.Array(ToolRule),
    /** Scoped denials (SDK `disallowedTools`), in depth only: the VM is the boundary. */
    deny: Schema.Array(ToolRule),
  }),
  /** MCP servers from the registry; `allow` narrows the tools (absent = all the server grants). */
  mcp: Schema.Record(McpServerName, Schema.Struct({ allow: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)) })),
  subagents: Schema.Record(Schema.String, AgentSubagent),
  /** `bypassPermissions` is not expressible. */
  permissionMode: Schema.Literals(["dontAsk", "acceptEdits", "plan"]),
  /** What of the repository's own Claude config is used: nothing, CLAUDE.md as quoted text, or all of it. */
  repoConfig: Schema.Literals(["none", "text", "trusted"]),
  /** May work on the repository containing the deployed agent declarations. */
  allowAgentSource: Schema.optionalKey(Schema.Boolean),
  /** Agents a result of this one may be handed to. */
  handoffs: Schema.Array(AgentName),
  git: Schema.Struct({ push: Schema.Boolean, openPullRequest: Schema.Boolean }),
  /**
   * Repositories allowed beyond the environment's own: `owner/name`, or `owner/*` for every repository of that
   * owner the GitHub App is installed on.
   */
  repositories: Schema.Array(pattern(/^[\w.-]+\/(?:[\w.-]+|\*)$/)),
  limits: AgentLimits,
});
export type AgentSpec = typeof AgentSpec.Type;

/** Everything the runner needs to become the agent. No secrets, no URLs. */
export const AgentBundle = Schema.Struct({
  spec: AgentSpec,
  /** Role prompt, appended to the Claude Code system prompt. */
  instructions: Schema.NonEmptyString,
  /** Skill files by path relative to the plugin's `skills/`, e.g. `triage/SKILL.md`. */
  skills: Schema.Record(Schema.String, Schema.String),
  /** Draft-07 JSON Schema of the structured result, if the agent declares one. */
  outputSchema: Schema.NullOr(Schema.JsonObject),
  /** sha256 hex over everything above (canonical JSON). */
  hash: pattern(/^[0-9a-f]{64}$/),
});
export type AgentBundle = typeof AgentBundle.Type;
