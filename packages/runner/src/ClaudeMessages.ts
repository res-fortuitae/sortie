/** Claude Agent SDK messages → `AgentEvent`s, as a pure reducer. */
import type { AgentAuth, SessionErrorCode } from "@sortie/core";
import type { AccountInfo, SDKMessage, SDKRateLimitInfo, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { AgentEvent, AgentRateLimit } from "./AgentRunner.ts";
import { truncate } from "./Text.ts";

const MAX_PARAMETER_LENGTH = 300;
const MAX_RESULT_LENGTH = 2000;

const isRecord = (u: unknown): u is Readonly<Record<string, unknown>> => typeof u === "object" && u !== null;
const str = (u: unknown): string | undefined => (typeof u === "string" && u.length > 0 ? u : undefined);
const blocks = (content: unknown): ReadonlyArray<Readonly<Record<string, unknown>>> =>
  Array.isArray(content) ? content.filter(isRecord) : [];

const PARAMETER_FIELDS: Readonly<Record<string, ReadonlyArray<string>>> = {
  Bash: ["command"],
  Read: ["file_path"],
  Write: ["file_path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  NotebookEdit: ["notebook_path"],
  WebFetch: ["url"],
  WebSearch: ["query"],
  Task: ["description", "prompt"],
  Agent: ["description", "prompt"],
};

const encodeJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** One-line summary of a tool call's input, e.g. the Bash command or the file path. */
export const summarizeToolInput = (tool: string, input: unknown): string => {
  const fields = isRecord(input) ? input : {};
  const known = (PARAMETER_FIELDS[tool] ?? []).map((name) => str(fields[name])).find((value) => value !== undefined);
  const path = str(fields["path"]);
  const search = tool === "Glob" || tool === "Grep" ? [str(fields["pattern"]), path].filter(Boolean).join(" in ") : "";
  const todos = tool === "TodoWrite" && Array.isArray(fields["todos"]) ? `${fields["todos"].length} todos` : "";
  const summary =
    known ||
    search ||
    todos ||
    Object.values(fields).map(str).find((value) => value !== undefined) ||
    Option.getOrElse(encodeJson(input), () => "");
  return truncate(summary.replace(/\s+/g, " ").trim(), MAX_PARAMETER_LENGTH);
};

/** Flatten a `tool_result` block's content to text (images become `[image]`). */
export const toolResultText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : blocks(content)
        .map((block) => (block["type"] === "text" ? (str(block["text"]) ?? "") : block["type"] === "image" ? "[image]" : ""))
        .filter((text) => text.length > 0)
        .join("\n");

/** Why the account the CLI reports is not the one this session must use. */
export const accountMismatch = (auth: AgentAuth, account: AccountInfo): string | undefined => {
  if (auth._tag === "api_key") return undefined;
  if (account.apiProvider !== undefined && account.apiProvider !== "firstParty") {
    return `expected the Claude subscription, got provider ${account.apiProvider}`;
  }
  return account.apiKeySource !== undefined && account.apiKeySource !== "none"
    ? `expected the Claude subscription, got an API key (${account.apiKeySource})`
    : undefined;
};

/**
 * Why a message must not be processed: the first one that carries work has
 * to follow an `init` proving which credential is in use.
 */
export const messageMismatch = (auth: AgentAuth, verified: boolean, message: SDKMessage): string | undefined => {
  if (message.type === "system" && message.subtype === "init") {
    if (message.permissionMode === "bypassPermissions") return "the agent runs without permission checks";
    const expected = auth._tag !== "api_key" ? "none" : "ANTHROPIC_API_KEY";
    return message.apiKeySource === expected
      ? undefined
      : `expected apiKeySource ${expected}, got ${String(message.apiKeySource)}`;
  }
  if (verified) return undefined;
  const works =
    message.type === "assistant" ||
    message.type === "stream_event" ||
    (message.type === "result" && !message.is_error);
  return works ? "the agent started working before it reported its credential" : undefined;
};

/** The SDK passes on the API's header, which is in epoch seconds. */
const epochMs = (value: number): number => Math.round(value < 1e11 ? value * 1000 : value);

export const toRateLimit = (info: SDKRateLimitInfo): AgentRateLimit => {
  const usingOverage =
    info.isUsingOverage === true || info.overageInUse === true || info.rateLimitType === "overage";
  const resetsAt = info.resetsAt ?? info.overageResetsAt;
  return {
    // Paid usage beyond the plan is a limit, not a service.
    status: usingOverage ? "rejected" : info.status,
    usingOverage,
    ...(info.rateLimitType === undefined ? {} : { limitType: info.rateLimitType }),
    ...(resetsAt === undefined ? {} : { resetsAt: epochMs(resetsAt) }),
  };
};

export interface MapperState {
  /** Calls by `tool_use.id`, so that a result repeats its call. */
  readonly tools: ReadonlyMap<string, { readonly tool: string; readonly parameter: string }>;
  /** Latest text, held back: the turn's last one is its result and not also a thought. */
  readonly pendingText: string | undefined;
  readonly costUsd: number;
  /** Model calls of finished turns, and of the current one. */
  readonly finishedTurns: number;
  readonly currentTurns: number;
  readonly lastMessageId: string | undefined;
  readonly errorCode: SessionErrorCode | undefined;
  /** The model the session asked for; reported beside what was observed, never in its place. */
  readonly requestedModel: string | null;
  /** `system/init.model`: what the CLI says it will use. */
  readonly reportedModel: string | null;
  /** Models that answered this turn's API calls (`assistant.message.model`, `result.modelUsage`). */
  readonly executedModels: ReadonlyArray<string>;
}

export const initialMapperState: MapperState = {
  tools: new Map(),
  pendingText: undefined,
  costUsd: 0,
  finishedTurns: 0,
  currentTurns: 0,
  lastMessageId: undefined,
  errorCode: undefined,
  requestedModel: null,
  reportedModel: null,
  executedModels: [],
};

/** A model id as the API reports it; the SDK's placeholder for synthetic (non-API) messages is not one. */
const MODEL_ID = /^[A-Za-z0-9][\w.:@/-]{0,127}$/;
const modelId = (value: unknown): string | undefined =>
  typeof value === "string" && MODEL_ID.test(value) && value !== "<synthetic>" ? value : undefined;

const observed = (state: MapperState, ...models: ReadonlyArray<unknown>): MapperState => {
  const found = models.map(modelId).filter((model): model is string => model !== undefined && !state.executedModels.includes(model));
  return found.length === 0 ? state : { ...state, executedModels: [...state.executedModels, ...found].slice(0, 8) };
};

type Step = readonly [MapperState, ReadonlyArray<AgentEvent>];

const thought = (text: string, ephemeral: boolean): AgentEvent => ({ _tag: "Thought", text, ephemeral });

const flushText = (state: MapperState): Step =>
  state.pendingText === undefined
    ? [state, []]
    : [{ ...state, pendingText: undefined }, [thought(state.pendingText, false)]];

const assistantBlock = (state: MapperState, block: Readonly<Record<string, unknown>>, subagent: boolean): Step => {
  switch (block["type"]) {
    case "thinking": {
      const text = str(block["thinking"]);
      if (text === undefined) return [state, []];
      const [next, flushed] = flushText(state);
      return [next, [...flushed, thought(text, true)]];
    }
    case "text": {
      const text = str(block["text"])?.trim();
      if (!text) return [state, []];
      if (subagent) return [state, [thought(text, true)]];
      const [next, flushed] = flushText(state);
      return [{ ...next, pendingText: text }, flushed];
    }
    case "tool_use":
    case "server_tool_use":
    case "mcp_tool_use": {
      const [next, flushed] = flushText(state);
      const tool = str(block["name"]) ?? "tool";
      const parameter = summarizeToolInput(tool, block["input"]);
      const id = str(block["id"]);
      return [
        id === undefined ? next : { ...next, tools: new Map(next.tools).set(id, { tool, parameter }) },
        [...flushed, { _tag: "Action", tool, parameter }],
      ];
    }
    default:
      return [state, []];
  }
};

const resultBlock = (state: MapperState, block: Readonly<Record<string, unknown>>): Step => {
  if (block["type"] !== "tool_result") return [state, []];
  const id = str(block["tool_use_id"]) ?? "";
  const call = state.tools.get(id);
  const tools = new Map(state.tools);
  tools.delete(id);
  const text = toolResultText(block["content"]);
  return [
    { ...state, tools },
    [
      {
        _tag: "Action",
        tool: call?.tool ?? "tool",
        parameter: call?.parameter ?? "",
        result: truncate(block["is_error"] === true ? `Error: ${text}` : text, MAX_RESULT_LENGTH),
      },
    ],
  ];
};

const fold = (
  state: MapperState,
  items: ReadonlyArray<Readonly<Record<string, unknown>>>,
  step: (state: MapperState, block: Readonly<Record<string, unknown>>) => Step,
): Step =>
  items.reduce<Step>(
    ([current, events], item) => {
      const [next, more] = step(current, item);
      return [next, [...events, ...more]];
    },
    [state, []],
  );

const ASSISTANT_ERRORS: Readonly<Record<string, SessionErrorCode>> = {
  authentication_failed: "claude_auth_expired",
  oauth_org_not_allowed: "claude_auth_expired",
  account_on_hold: "needs_credentials",
  verification_required: "needs_credentials",
  billing_error: "needs_credentials",
  rate_limit: "rate_limited",
};

const STATUS_ERRORS: Readonly<Record<number, SessionErrorCode>> = { 401: "claude_auth_expired", 429: "rate_limited" };

const RESULT_ERRORS: Readonly<Record<string, { readonly text: string; readonly code: SessionErrorCode }>> = {
  error_max_turns: { text: "Stopped: the maximum number of turns was reached.", code: "budget_exhausted" },
  error_max_budget_usd: { text: "Stopped: the session budget was exhausted.", code: "budget_exhausted" },
  error_max_structured_output_retries: {
    text: "The agent could not produce a result in the required format.",
    code: "runner_failed",
  },
};

const decodeStructured = Schema.decodeUnknownOption(Schema.Json);

const resultText = (message: SDKResultMessage): string => {
  if (message.subtype === "success") return message.result;
  // The CLI's internal diagnostics are not for people.
  const lines = message.errors.filter((line) => line.trim().length > 0 && !line.startsWith("[ede_diagnostic]"));
  return lines.length > 0
    ? lines.join("\n")
    : (RESULT_ERRORS[message.subtype]?.text ?? "The agent stopped with an error (or was interrupted).");
};

const turnEnded = (state: MapperState, message: SDKResultMessage): Step => {
  const text = resultText(message);
  const isError = message.is_error || message.subtype !== "success";
  const [flushed, events] =
    state.pendingText !== undefined && state.pendingText !== text.trim() ? flushText(state) : [state, []];
  const finishedTurns = flushed.finishedTurns + Math.max(flushed.currentTurns, message.num_turns);
  const costUsd = Math.max(flushed.costUsd, message.total_cost_usd);
  const status = message.subtype === "success" ? (message.api_error_status ?? 0) : 0;
  const code = isError ? (state.errorCode ?? STATUS_ERRORS[status] ?? RESULT_ERRORS[message.subtype]?.code) : undefined;
  const structured =
    message.subtype === "success" && message.structured_output !== undefined
      ? decodeStructured(message.structured_output)
      : Option.none();
  const counted = observed(state, ...Object.keys(isRecord(message.modelUsage) ? message.modelUsage : {}));
  const models = { requested: state.requestedModel, reported: state.reportedModel, executed: [...counted.executedModels] };
  return [
    { ...flushed, pendingText: undefined, tools: new Map(), costUsd, finishedTurns, currentTurns: 0, errorCode: undefined, executedModels: [] },
    [
      ...events,
      {
        _tag: "TurnEnded",
        text,
        isError,
        costUsd,
        numTurns: finishedTurns,
        ...(Option.isSome(structured) ? { structured: structured.value } : {}),
        ...(code === undefined ? {} : { code }),
        models,
      },
    ],
  ];
};

/** What the running turn has shown so far, for a live report. */
export const liveModels = (state: MapperState): AgentEvent => ({
  _tag: "ModelsObserved",
  models: { requested: state.requestedModel, reported: state.reportedModel, executed: [...state.executedModels] },
});

/** Each new observation is reported at once, not only when the turn ends. */
export const mapMessage = (initial: MapperState, message: SDKMessage): Step => {
  const [next, events] = mapMessageOnly(initial, message);
  const changed = next.reportedModel !== initial.reportedModel ||
    (next.executedModels.length > initial.executedModels.length && message.type !== "result");
  return changed ? [next, [liveModels(next), ...events]] : [next, events];
};

const mapMessageOnly = (initial: MapperState, message: SDKMessage): Step => {
  let state = initial;
  switch (message.type) {
    case "system":
      return message.subtype === "init" ? [{ ...state, reportedModel: modelId(message.model) ?? null }, []] : [state, []];
    case "assistant": {
      state = observed(state, message.message.model);
      const subagent = message.parent_tool_use_id !== null;
      const errorCode = message.error === undefined ? undefined : ASSISTANT_ERRORS[message.error];
      // One model call arrives as several messages with the same id.
      const isNewCall = !subagent && str(message.message.id) !== undefined && message.message.id !== state.lastMessageId;
      const counted: MapperState = {
        ...state,
        ...(errorCode === undefined ? {} : { errorCode }),
        ...(isNewCall ? { currentTurns: state.currentTurns + 1, lastMessageId: message.message.id } : {}),
      };
      const [next, events] = fold(counted, blocks(message.message.content), (current, block) =>
        assistantBlock(current, block, subagent),
      );
      return [
        next,
        isNewCall
          ? [...events, { _tag: "Usage", costUsd: next.costUsd, numTurns: next.finishedTurns + next.currentTurns }]
          : events,
      ];
    }
    case "user":
      return fold(state, blocks(message.message.content), resultBlock);
    case "rate_limit_event":
      return [state, [{ _tag: "RateLimit", ...toRateLimit(message.rate_limit_info) }]];
    case "result":
      return turnEnded(state, message);
    default:
      return [state, []];
  }
};
