/**
 * `AgentRunner` backed by the Claude Agent SDK.
 *
 * The SDK spawns its native `claude` binary (resolved from the optional
 * platform package, e.g. `@anthropic-ai/claude-agent-sdk-linux-x64`), so the
 * SDK must stay `external` in the runner bundle and be `npm install`ed in
 * the sandbox snapshot (see `Sandbox.ts`).
 *
 * The SDK is loaded with a dynamic `import()` so that code which merely
 * references this module (e.g. a control-plane bundle importing an
 * environment registry) never pulls the SDK in.
 *
 * The session uses streaming input: the first prompt and every follow-up are
 * pushed into an async queue the SDK iterates, so one `query()` lives for the
 * whole session and keeps its context across turns.
 */
import type { AgentAuth } from "@sortie/core";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import {
  AgentError,
  AgentEvent,
  AgentRunner,
  type AgentSessionHandle,
  type AgentStartOptions,
} from "./AgentRunner.ts";

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

export const MAX_PARAMETER_LENGTH = 300;
export const MAX_RESULT_LENGTH = 2000;

export const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;

const isRecord = (u: unknown): u is Record<string, unknown> => typeof u === "object" && u !== null;

const str = (u: unknown): string | undefined => (typeof u === "string" && u.length > 0 ? u : undefined);

/** One-line-ish summary of a tool call's input, e.g. the Bash command or the file path. */
export const summarizeToolInput = (tool: string, input: unknown): string => {
  const i = isRecord(input) ? input : {};
  const withPath = (head: string | undefined) => {
    const path = str(i["path"]);
    return head === undefined ? (path ?? "") : path ? `${head} in ${path}` : head;
  };
  let summary: string | undefined;
  switch (tool) {
    case "Bash":
      summary = str(i["command"]);
      break;
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
      summary = str(i["file_path"]);
      break;
    case "NotebookEdit":
      summary = str(i["notebook_path"]);
      break;
    case "Glob":
    case "Grep":
      summary = withPath(str(i["pattern"]));
      break;
    case "WebFetch":
      summary = str(i["url"]);
      break;
    case "WebSearch":
      summary = str(i["query"]);
      break;
    case "Task":
    case "Agent":
      summary = str(i["description"]) ?? str(i["prompt"]);
      break;
    case "TodoWrite":
      summary = Array.isArray(i["todos"]) ? `${i["todos"].length} todos` : undefined;
      break;
  }
  if (summary === undefined) {
    // Unknown/MCP tool: first string field, else compact JSON.
    summary = Object.values(i).map(str).find((v) => v !== undefined);
    if (summary === undefined) {
      try {
        summary = JSON.stringify(input) ?? "";
      } catch {
        summary = "";
      }
    }
  }
  return truncate(summary.replace(/\s+/g, " ").trim(), MAX_PARAMETER_LENGTH);
};

/** Flatten a `tool_result` block's content to text (images become `[image]`). */
export const toolResultText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!isRecord(block)) return "";
      if (block["type"] === "text") return typeof block["text"] === "string" ? block["text"] : "";
      if (block["type"] === "image") return "[image]";
      return "";
    })
    .filter((s) => s.length > 0)
    .join("\n");
};

/**
 * A stateful mapper from SDK messages to `AgentEvent`s. State:
 * - tool calls by `tool_use.id`, so a later `tool_result` is reported as the
 *   same action (tool + parameter) with its result;
 * - the latest assistant text, held back by one step so the turn's final
 *   text (which equals `result.result`) is not reported twice — once as a
 *   thought and again as the turn's response.
 */
export const makeMessageMapper = () => {
  const tools = new Map<string, { readonly tool: string; readonly parameter: string }>();
  let pendingText: string | undefined;

  const flushText = (out: Array<AgentEvent>) => {
    if (pendingText !== undefined) out.push(AgentEvent.thought(pendingText, false));
    pendingText = undefined;
  };

  return (message: SDKMessage): ReadonlyArray<AgentEvent> => {
    const out: Array<AgentEvent> = [];
    switch (message.type) {
      case "assistant": {
        const content: unknown = message.message.content;
        const subagent = message.parent_tool_use_id !== null;
        for (const block of Array.isArray(content) ? content : []) {
          if (!isRecord(block)) continue;
          switch (block["type"]) {
            case "thinking": {
              const text = str(block["thinking"]);
              if (text) {
                flushText(out);
                out.push(AgentEvent.thought(text, true));
              }
              break;
            }
            case "text": {
              const text = str(block["text"])?.trim();
              if (!text) break;
              if (subagent) {
                out.push(AgentEvent.thought(text, true));
              } else {
                flushText(out);
                pendingText = text;
              }
              break;
            }
            case "tool_use":
            case "server_tool_use":
            case "mcp_tool_use": {
              flushText(out);
              const tool = str(block["name"]) ?? "tool";
              const parameter = summarizeToolInput(tool, block["input"]);
              const id = str(block["id"]);
              if (id) tools.set(id, { tool, parameter });
              out.push(AgentEvent.action(tool, parameter));
              break;
            }
          }
        }
        break;
      }
      case "user": {
        const content: unknown = message.message.content;
        for (const block of Array.isArray(content) ? content : []) {
          if (!isRecord(block) || block["type"] !== "tool_result") continue;
          const id = str(block["tool_use_id"]);
          const call = id ? tools.get(id) : undefined;
          if (id) tools.delete(id);
          const text = toolResultText(block["content"]);
          const result = truncate(block["is_error"] === true ? `Error: ${text}` : text, MAX_RESULT_LENGTH);
          out.push(AgentEvent.action(call?.tool ?? "tool", call?.parameter ?? "", result));
        }
        break;
      }
      case "result": {
        const text =
          message.subtype === "success"
            ? message.result
            : resultErrors(message.errors) ?? resultErrorText(message.subtype);
        if (pendingText !== undefined && pendingText !== text.trim()) flushText(out);
        pendingText = undefined;
        out.push(
          AgentEvent.turnCompleted({
            text,
            isError: message.is_error || message.subtype !== "success",
            costUsd: message.total_cost_usd,
            numTurns: message.num_turns,
          }),
        );
        break;
      }
      default:
        break;
    }
    return out;
  };
};

/** Human-readable error lines (drops the CLI's internal `[ede_diagnostic]` lines). */
const resultErrors = (errors: ReadonlyArray<string> | undefined): string | undefined => {
  const lines = (errors ?? []).filter((e) => e.trim().length > 0 && !e.startsWith("[ede_diagnostic]"));
  return lines.length > 0 ? lines.join("\n") : undefined;
};

const resultErrorText = (subtype: string): string => {
  switch (subtype) {
    case "error_max_turns":
      return "Stopped: the maximum number of turns was reached.";
    case "error_max_budget_usd":
      return "Stopped: the session budget was exhausted.";
    case "error_during_execution":
      return "The agent stopped with an error (or was interrupted).";
    default:
      return `The agent stopped (${subtype}).`;
  }
};

/** A user message for the SDK's streaming input. */
export const userMessage = (text: string): SDKUserMessage => ({
  type: "user",
  message: { role: "user", content: text },
  parent_tool_use_id: null,
});

/**
 * An unbounded push-based `AsyncIterable` — the SDK's streaming input. The
 * iterator waits for the next `push` and finishes after `end()`.
 */
export class AsyncInputQueue<T> implements AsyncIterable<T> {
  private readonly buffer: Array<T> = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private ended = false;

  push(value: T): boolean {
    if (this.ended) return false;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.buffer.push(value);
    return true;
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  get isEnded(): boolean {
    return this.ended;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.buffer.length > 0) return Promise.resolve({ value: this.buffer.shift() as T, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** Every variable that would win over, or redirect, the session's own credential; `undefined` unsets it. */
const NO_CREDENTIALS = {
  ANTHROPIC_API_KEY: undefined,
  ANTHROPIC_AUTH_TOKEN: undefined,
  ANTHROPIC_BASE_URL: undefined,
  CLAUDE_CODE_OAUTH_TOKEN: undefined,
  CLAUDE_CODE_USE_BEDROCK: undefined,
  CLAUDE_CODE_USE_VERTEX: undefined,
  CLAUDE_CODE_USE_FOUNDRY: undefined,
} as const;

const credentialEnv = (auth: AgentAuth): Readonly<Record<string, string | undefined>> =>
  auth._tag === "oauth"
    ? { ...NO_CREDENTIALS, CLAUDE_CODE_OAUTH_TOKEN: Redacted.value(auth.token) }
    : { ...NO_CREDENTIALS, ANTHROPIC_BASE_URL: auth.baseUrl, ANTHROPIC_API_KEY: Redacted.value(auth.key) };

/** The SDK `Options` for a session (exported for inspection/tests). */
export const claudeOptions = (
  options: AgentStartOptions,
  abortController: AbortController,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Options => {
  const executable = baseEnv["CLAUDE_CODE_EXECUTABLE"];
  return {
    cwd: options.cwd,
    model: options.model,
    systemPrompt: { type: "preset", preset: "claude_code", append: options.systemPromptAppend },
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    // `env` REPLACES the child environment, so start from the process env.
    env: {
      ...baseEnv,
      ...options.env,
      ...credentialEnv(options.auth),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      // The binary refuses bypassPermissions as root unless this is set.
      IS_SANDBOX: "1",
    },
    maxTurns: options.maxTurns,
    maxBudgetUsd: options.maxBudgetUsd,
    // Load the repository's CLAUDE.md / .claude settings, nothing from $HOME.
    settingSources: ["project"],
    abortController,
    stderr: (data) => {
      process.stderr.write(`[claude] ${data}`);
    },
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
  };
};

// ---------------------------------------------------------------------------
// Layer
// ---------------------------------------------------------------------------

const loadSdk = Effect.tryPromise({
  try: () => import("@anthropic-ai/claude-agent-sdk"),
  catch: (cause) => new AgentError({ message: `cannot load @anthropic-ai/claude-agent-sdk: ${String(cause)}`, cause }),
});

const startClaude = (options: AgentStartOptions): Effect.Effect<AgentSessionHandle, AgentError> =>
  Effect.flatMap(loadSdk, ({ query }) => Effect.try({
    try: () => {
      const input = new AsyncInputQueue<SDKUserMessage>();
      input.push(userMessage(options.prompt));
      const abortController = new AbortController();
      const session = query({ prompt: input, options: claudeOptions(options, abortController) });
      const mapper = makeMessageMapper();
      let closed = false;

      const close = Effect.sync(() => {
        if (closed) return;
        closed = true;
        input.end();
        // Give the CLI a moment to exit on end-of-input, then force it.
        setTimeout(() => {
          try {
            session.close();
          } catch {
            // already closed
          }
        }, 5_000).unref?.();
      });

      const handle: AgentSessionHandle = {
        events: Stream.fromAsyncIterable(
          session,
          (cause) => new AgentError({ message: `claude agent failed: ${String(cause)}`, cause }),
        ).pipe(
          // Once WE ended the input, the CLI exits; after an error result it
          // exits non-zero and the SDK rethrows that result as an error
          // (observed with 0.3.326). That is a normal end of the session.
          Stream.catchCause((cause) => (closed ? Stream.empty : Stream.failCause(cause))),
          Stream.flatMap((message) => Stream.fromIterable(mapper(message))),
        ),
        prompt: (text) =>
          Effect.sync(() => {
            input.push(userMessage(text));
          }),
        interrupt: Effect.tryPromise(() => session.interrupt()).pipe(
          Effect.ignore,
          Effect.timeout("10 seconds"),
          Effect.ignore,
        ),
        close,
      };
      return handle;
    },
    catch: (cause) => new AgentError({ message: `failed to start claude: ${String(cause)}`, cause }),
  }));

/** `AgentRunner` implemented with the Claude Agent SDK. */
export const layerClaude: Layer.Layer<AgentRunner> = Layer.succeed(AgentRunner, {
  start: (options) => Effect.acquireRelease(startClaude(options), (handle) => handle.close),
});
