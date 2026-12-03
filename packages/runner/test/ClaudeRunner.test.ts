import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import {
  AsyncInputQueue,
  claudeOptions,
  makeMessageMapper,
  summarizeToolInput,
  toolResultText,
  truncate,
  userMessage,
} from "../src/ClaudeRunner.ts";

const sdk = (m: unknown) => m as SDKMessage;

const assistant = (content: ReadonlyArray<unknown>, parent: string | null = null) =>
  sdk({
    type: "assistant",
    message: { id: "msg", role: "assistant", content, model: "claude", stop_reason: null },
    parent_tool_use_id: parent,
    uuid: "u",
    session_id: "s",
  });

const toolResult = (tool_use_id: string, content: unknown, is_error = false) =>
  sdk({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id, content, is_error }] },
    parent_tool_use_id: null,
    session_id: "s",
  });

const success = (result: string, cost = 0.12, turns = 3) =>
  sdk({
    type: "result",
    subtype: "success",
    result,
    is_error: false,
    total_cost_usd: cost,
    num_turns: turns,
    duration_ms: 1,
    duration_api_ms: 1,
    session_id: "s",
  });

describe("makeMessageMapper", () => {
  test("a full turn: thinking, text, tool call + result, final text deduplicated", () => {
    const map = makeMessageMapper();
    const events = [
      sdk({ type: "system", subtype: "init", session_id: "s" }),
      assistant([{ type: "thinking", thinking: "Let me look at the repo", signature: "x" }]),
      assistant([{ type: "text", text: "I'll list the files." }]),
      assistant([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -la\n  src", description: "list" } }]),
      toolResult("t1", "a.ts\nb.ts"),
      assistant([{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: "/w/a.ts", old_string: "a", new_string: "b" } }]),
      toolResult("t2", [{ type: "text", text: "boom" }], true),
      assistant([{ type: "text", text: "Done: fixed a.ts" }]),
      success("Done: fixed a.ts"),
    ].flatMap(map);

    expect(events).toEqual([
      { _tag: "Thought", text: "Let me look at the repo", ephemeral: true },
      { _tag: "Thought", text: "I'll list the files.", ephemeral: false },
      { _tag: "Action", tool: "Bash", parameter: "ls -la src" },
      { _tag: "Action", tool: "Bash", parameter: "ls -la src", result: "a.ts\nb.ts" },
      { _tag: "Action", tool: "Edit", parameter: "/w/a.ts" },
      { _tag: "Action", tool: "Edit", parameter: "/w/a.ts", result: "Error: boom" },
      { _tag: "TurnCompleted", text: "Done: fixed a.ts", isError: false, costUsd: 0.12, numTurns: 3 },
    ]);
  });

  test("pending text that differs from the result is still reported", () => {
    const map = makeMessageMapper();
    const events = [assistant([{ type: "text", text: "intermediate" }]), success("final")].flatMap(map);
    expect(events.map((e) => e._tag)).toEqual(["Thought", "TurnCompleted"]);
    expect(events[0]).toEqual({ _tag: "Thought", text: "intermediate", ephemeral: false });
  });

  test("error results become isError turn completions", () => {
    const map = makeMessageMapper();
    const [maxTurns] = map(
      sdk({ type: "result", subtype: "error_max_turns", is_error: true, errors: [], total_cost_usd: 1.5, num_turns: 50 }),
    );
    expect(maxTurns).toEqual({
      _tag: "TurnCompleted",
      text: "Stopped: the maximum number of turns was reached.",
      isError: true,
      costUsd: 1.5,
      numTurns: 50,
    });
    const [withErrors] = map(
      sdk({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["a", "[ede_diagnostic] x", "b"], total_cost_usd: 2, num_turns: 51 }),
    );
    expect(withErrors).toMatchObject({ text: "a\nb", isError: true, costUsd: 2 });
  });

  test("subagent text is ephemeral; unknown tool results still map", () => {
    const map = makeMessageMapper();
    expect(map(assistant([{ type: "text", text: "sub" }], "parent"))).toEqual([
      { _tag: "Thought", text: "sub", ephemeral: true },
    ]);
    expect(map(toolResult("nope", "x"))).toEqual([{ _tag: "Action", tool: "tool", parameter: "", result: "x" }]);
  });

  test("ignores other message types and plain string user messages", () => {
    const map = makeMessageMapper();
    expect(map(sdk({ type: "user", message: { role: "user", content: "hi" }, parent_tool_use_id: null }))).toEqual([]);
    expect(map(sdk({ type: "stream_event", event: {} }))).toEqual([]);
    expect(map(sdk({ type: "system", subtype: "status" }))).toEqual([]);
  });
});

describe("helpers", () => {
  test("summarizeToolInput", () => {
    expect(summarizeToolInput("Bash", { command: "bun test" })).toBe("bun test");
    expect(summarizeToolInput("Read", { file_path: "/a/b.ts" })).toBe("/a/b.ts");
    expect(summarizeToolInput("Grep", { pattern: "TODO", path: "src" })).toBe("TODO in src");
    expect(summarizeToolInput("Glob", { pattern: "**/*.ts" })).toBe("**/*.ts");
    expect(summarizeToolInput("WebFetch", { url: "https://x" })).toBe("https://x");
    expect(summarizeToolInput("TodoWrite", { todos: [1, 2] })).toBe("2 todos");
    expect(summarizeToolInput("mcp__x__y", { n: 1, q: "first string" })).toBe("first string");
    expect(summarizeToolInput("Other", { n: 1 })).toBe('{"n":1}');
    expect(summarizeToolInput("Bash", { command: "x".repeat(1000) }).length).toBe(300);
  });

  test("toolResultText + truncate", () => {
    expect(toolResultText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe(
      "a\n[image]\nb",
    );
    expect(toolResultText(undefined)).toBe("");
    expect(truncate("abcdef", 4)).toBe("abc…");
    expect(truncate("abc", 4)).toBe("abc");
  });

  test("claudeOptions routes through the proxy and allows bypass as root", () => {
    const options = claudeOptions(
      {
        prompt: "p",
        cwd: "/workspace/sample",
        model: "claude-sonnet",
        systemPromptAppend: "append",
        auth: { _tag: "api_key", baseUrl: "https://worker/llm/k", key: Redacted.make("session-token") },
        maxBudgetUsd: 5,
        maxTurns: 10,
      },
      new AbortController(),
      { PATH: "/usr/bin", ANTHROPIC_API_KEY: "real-key-must-not-leak" },
    );
    expect(options.env).toMatchObject({
      PATH: "/usr/bin",
      ANTHROPIC_BASE_URL: "https://worker/llm/k",
      ANTHROPIC_API_KEY: "session-token",
      IS_SANDBOX: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.allowDangerouslySkipPermissions).toBe(true);
    expect(options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "append" });
    expect(options.settingSources).toEqual(["project"]);
    expect(options.pathToClaudeCodeExecutable).toBeUndefined();
  });
});

describe("subscription auth", () => {
  test("only the OAuth token reaches the agent, whatever the runner's own environment holds", () => {
    const options = claudeOptions(
      {
        prompt: "p",
        cwd: "/w",
        model: "claude-sonnet",
        systemPromptAppend: "append",
        auth: { _tag: "oauth", token: Redacted.make("oauth-token") },
        maxBudgetUsd: 5,
        maxTurns: 10,
        env: { ANTHROPIC_AUTH_TOKEN: "extra" },
      },
      new AbortController(),
      {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "k",
        ANTHROPIC_BASE_URL: "https://elsewhere",
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CODE_USE_VERTEX: "1",
      },
    );
    const set = Object.entries(options.env ?? {}).filter(([, value]) => value !== undefined);
    expect(Object.fromEntries(set)).toMatchObject({ PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "oauth-token" });
    expect(set.map(([key]) => key).filter((key) => /^ANTHROPIC_|^CLAUDE_CODE_USE_/.test(key))).toEqual([]);
  });
});

describe("AsyncInputQueue", () => {
  test("delivers pushed values in order, waits, and ends", async () => {
    const queue = new AsyncInputQueue<string>();
    queue.push("a");
    const seen: Array<string> = [];
    const consumer = (async () => {
      for await (const v of queue) seen.push(v);
    })();
    await Bun.sleep(5);
    queue.push("b");
    await Bun.sleep(5);
    expect(seen).toEqual(["a", "b"]);
    queue.end();
    await consumer;
    expect(queue.push("c")).toBe(false);
    expect(userMessage("hi")).toEqual({
      type: "user",
      message: { role: "user", content: "hi" },
      parent_tool_use_id: null,
    });
  });
});
