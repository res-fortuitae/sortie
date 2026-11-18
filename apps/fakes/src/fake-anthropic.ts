/**
 * Fake Anthropic Messages API.
 *
 *   POST /v1/messages               stream: true (SSE) or JSON
 *   POST /v1/messages/count_tokens  → { input_tokens }
 *   GET  /__fake/requests           every request received (newest last)
 *   POST /__fake/reset
 *   *                               → 404 Anthropic-shaped error
 *
 * Mode `scripted` (default): with a `Bash` tool and no `tool_result` in the
 * last user message → one `tool_use` of Bash that appends to AGENT_CHANGES.md;
 * once a `tool_result` is present → final text, `end_turn`. A prompt containing
 * `LONG_TURN_TRIGGER` gets a Bash call that writes the change then sleeps. Requests without
 * tools (Claude Code's small-model title/topic calls) get a short text reply.
 *
 * Mode `passthrough`: forward to the real API with `ANTHROPIC_API_KEY`.
 */
import { json, randomId, serve, type FakeServer, type ListenOptions } from "./http.ts";

export const DEFAULT_ANTHROPIC_PORT = 4103;

export const SCRIPTED_BASH_INPUT = {
  command: 'echo "Change made by fake agent at $(date -u +%FT%TZ)" >> AGENT_CHANGES.md && git status --short',
  description: "Make a change",
} as const;
/**
 * A prompt containing this phrase gets a LONG Bash turn instead (the change is
 * written, then the tool sleeps) — used to exercise the session deadline.
 */
export const LONG_TURN_TRIGGER = "[[fake:long-turn]]";
export const SCRIPTED_LONG_BASH_INPUT = {
  command:
    'echo "Long-running change by fake agent at $(date -u +%FT%TZ)" >> AGENT_CHANGES.md && git status --short && sleep 600',
  description: "Make a change, then work for a long time",
  timeout: 600000,
} as const;
/**
 * `[[fake:sleep:N]]` in the LATEST user message: the Bash call writes the
 * change, then sleeps N seconds (a turn of a known length, e.g. to cut the
 * network mid-turn). Only the latest message counts, so later prompts of the
 * same session are not affected.
 */
export const SLEEP_TRIGGER = /\[\[fake:sleep:(\d{1,4})\]\]/;
export const scriptedSleepBashInput = (seconds: number) =>
  ({
    command: `echo "Change made by fake agent at $(date -u +%FT%TZ)" >> AGENT_CHANGES.md && git status --short && sleep ${seconds}`,
    description: `Make a change, then work for ${seconds}s`,
    timeout: 600000,
  }) as const;

/** Text of the most recent user message (string or text blocks). */
const lastUserText = (messages: unknown): string => {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const message: unknown = messages[i];
    if (!isRecord(message) || message["role"] !== "user") continue;
    const content = message["content"];
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((block) => (isRecord(block) && typeof block["text"] === "string" ? block["text"] : "")).join("\n");
  }
  return "";
};

export const SCRIPTED_FINAL_TEXT = "Done: I appended a line to AGENT_CHANGES.md.";

export type FakeAnthropicMode = "scripted" | "passthrough";

export type ReplyKind = "tool_use" | "final_text" | "text" | "count_tokens" | "passthrough" | "unauthorized" | "not_found" | "bad_request";

export interface RecordedAnthropicRequest {
  readonly at: string;
  readonly method: string;
  readonly path: string;
  /** The credential presented (`x-api-key`, else `Authorization: Bearer`). */
  readonly apiKey?: string;
  readonly model?: string;
  readonly stream: boolean;
  readonly toolNames: ReadonlyArray<string>;
  readonly lastUserHasToolResult: boolean;
  readonly reply: ReplyKind;
  readonly body?: unknown;
}

export interface FakeAnthropicState {
  requests: RecordedAnthropicRequest[];
  readonly mode: FakeAnthropicMode;
}

export interface FakeAnthropicOptions extends ListenOptions {
  readonly mode?: FakeAnthropicMode;
  /** Upstream for passthrough (default https://api.anthropic.com). */
  readonly upstreamUrl?: string;
  /** Real key for passthrough (default env ANTHROPIC_API_KEY). */
  readonly apiKey?: string;
  /** Keep at most this many recorded requests (default 500). */
  readonly maxRecorded?: number;
}

export type FakeAnthropic = FakeServer<FakeAnthropicState>;

type ContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool_use"; readonly id: string; readonly name: string; readonly input: unknown };

/**
 * Wire shape of a response content block. Every property the official SDK's
 * `TextBlock` / `ToolUseBlock` types declare as required is present
 * (`citations: null`, `caller: { type: "direct" }`), so streamed and
 * non-streamed messages are field-for-field identical after the SDK's
 * accumulator (`test/anthropic-sdk.contract.test.ts`).
 */
const wireBlock = (block: ContentBlock) =>
  block.type === "text"
    ? { type: "text" as const, text: block.text, citations: null }
    : { type: "tool_use" as const, id: block.id, name: block.name, input: block.input, caller: { type: "direct" as const } };

interface Reply {
  readonly kind: ReplyKind;
  readonly content: ReadonlyArray<ContentBlock>;
  readonly stopReason: "end_turn" | "tool_use";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const errorResponse = (status: number, type: string, message: string) =>
  json({ type: "error", error: { type, message }, request_id: randomId("req_fake_", 12) }, status);

const approxTokens = (value: unknown): number =>
  Math.max(1, Math.ceil((typeof value === "string" ? value : JSON.stringify(value ?? "")).length / 4));

const lastUserHasToolResult = (messages: unknown): boolean => {
  if (!Array.isArray(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message: unknown = messages[i];
    if (!isRecord(message) || message["role"] !== "user") continue;
    const content = message["content"];
    return Array.isArray(content) && content.some((block) => isRecord(block) && block["type"] === "tool_result");
  }
  return false;
};

const toolNamesOf = (tools: unknown): ReadonlyArray<string> =>
  Array.isArray(tools)
    ? tools.flatMap((t) => (isRecord(t) && typeof t["name"] === "string" ? [t["name"]] : []))
    : [];

const scriptedReply = (body: Record<string, unknown>): Reply => {
  const tools = toolNamesOf(body["tools"]);
  if (tools.length > 0) {
    if (tools.includes("Bash") && !lastUserHasToolResult(body["messages"])) {
      const long = JSON.stringify(body["messages"] ?? "").includes(LONG_TURN_TRIGGER);
      const sleep = SLEEP_TRIGGER.exec(lastUserText(body["messages"]));
      const input = long ? SCRIPTED_LONG_BASH_INPUT : sleep ? scriptedSleepBashInput(Number(sleep[1])) : SCRIPTED_BASH_INPUT;
      return {
        kind: "tool_use",
        stopReason: "tool_use",
        content: [{ type: "tool_use", id: randomId("toolu_01", 11), name: "Bash", input }],
      };
    }
    return { kind: "final_text", stopReason: "end_turn", content: [{ type: "text", text: SCRIPTED_FINAL_TEXT }] };
  }
  // Small-model side calls (session title, topic detection…).
  const raw = JSON.stringify([body["system"], body["messages"]]);
  const text = raw.includes("isNewTopic") ? '{"isNewTopic": false, "title": null}' : "Fake agent task";
  return { kind: "text", stopReason: "end_turn", content: [{ type: "text", text }] };
};

/** `Usage` with every property the SDK type declares. */
const usageFor = (body: Record<string, unknown>, content: ReadonlyArray<ContentBlock>) => ({
  input_tokens: approxTokens([body["system"], body["messages"], body["tools"]]),
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
  output_tokens: approxTokens(content) + 8,
  output_tokens_details: null,
  server_tool_use: null,
  service_tier: "standard" as const,
  inference_geo: null,
  speed: null,
});

/** `Message` envelope fields besides content/usage (all required-nullable in the SDK type). */
const messageEnvelope = (message: { id: string; model: string }) => ({
  id: message.id,
  type: "message" as const,
  role: "assistant" as const,
  model: message.model,
  container: null,
  diagnostics: null,
});

const chunk = (text: string, parts: number): string[] => {
  if (text.length === 0) return [""];
  const size = Math.max(1, Math.ceil(text.length / parts));
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
};

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** Render a reply as the exact Anthropic streaming event sequence. */
export const renderSse = (message: { id: string; model: string }, reply: Reply, usage: ReturnType<typeof usageFor>): string[] => {
  const events: string[] = [
    sse("message_start", {
      type: "message_start",
      message: {
        ...messageEnvelope(message),
        content: [],
        stop_reason: null,
        stop_sequence: null,
        stop_details: null,
        usage: { ...usage, output_tokens: 1 },
      },
    }),
    sse("ping", { type: "ping" }),
  ];
  reply.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push(
        sse("content_block_start", { type: "content_block_start", index, content_block: { ...wireBlock(block), text: "" } }),
      );
      for (const piece of chunk(block.text, 4)) {
        events.push(sse("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: piece } }));
      }
    } else {
      events.push(
        sse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { ...wireBlock(block), input: {} },
        }),
      );
      events.push(sse("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "" } }));
      for (const piece of chunk(JSON.stringify(block.input), 5)) {
        events.push(
          sse("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: piece } }),
        );
      }
    }
    events.push(sse("content_block_stop", { type: "content_block_stop", index }));
  });
  events.push(
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: reply.stopReason, stop_sequence: null, stop_details: null, container: null },
      // `MessageDeltaUsage`: cumulative totals for the whole message.
      usage: {
        input_tokens: usage.input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
        output_tokens: usage.output_tokens,
        output_tokens_details: null,
        server_tool_use: null,
      },
    }),
  );
  events.push(sse("message_stop", { type: "message_stop" }));
  return events;
};

const streamEvents = (events: ReadonlyArray<string>): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    async pull(controller) {
      if (i >= events.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(events[i++]!));
      await Bun.sleep(2);
    },
  });
};

const HOP_HEADERS = ["host", "content-length", "connection", "authorization", "x-api-key", "accept-encoding"];

export const startFakeAnthropic = (options: FakeAnthropicOptions = {}): FakeAnthropic => {
  const state: FakeAnthropicState = { requests: [], mode: options.mode ?? "scripted" };
  const maxRecorded = options.maxRecorded ?? 500;
  const upstream = (options.upstreamUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");

  const record = (entry: RecordedAnthropicRequest) => {
    state.requests.push(entry);
    if (state.requests.length > maxRecorded) state.requests.splice(0, state.requests.length - maxRecorded);
  };

  const credential = (request: Request): string | undefined => {
    const key = request.headers.get("x-api-key");
    if (key) return key;
    const auth = request.headers.get("authorization");
    const match = auth ? /^Bearer\s+(.+)$/i.exec(auth) : null;
    return match?.[1]?.trim() || undefined;
  };

  const passthrough = async (request: Request, url: URL, rawBody: string): Promise<Response> => {
    const realKey = options.apiKey ?? process.env["ANTHROPIC_API_KEY"];
    if (!realKey) return errorResponse(500, "api_error", "fake-anthropic passthrough: ANTHROPIC_API_KEY is not set");
    const headers = new Headers(request.headers);
    for (const h of HOP_HEADERS) headers.delete(h);
    headers.set("x-api-key", realKey);
    if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
    const response = await fetch(`${upstream}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: rawBody }),
    });
    const outHeaders = new Headers(response.headers);
    outHeaders.delete("content-encoding");
    outHeaders.delete("content-length");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: outHeaders });
  };

  return serve(options, DEFAULT_ANTHROPIC_PORT, state, async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && path === "/__fake/requests") return json(state.requests);
    if (request.method === "POST" && path === "/__fake/reset") {
      state.requests = [];
      return json({ ok: true });
    }

    const apiKey = credential(request);
    const isMessages = request.method === "POST" && (path === "/v1/messages" || path === "/v1/messages/count_tokens");
    const rawBody = request.method === "POST" ? await request.text() : "";
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = rawBody ? JSON.parse(rawBody) : {};
      if (isRecord(parsed)) body = parsed;
    } catch {
      // handled below
    }
    const base = {
      at: new Date().toISOString(),
      method: request.method,
      path,
      ...(apiKey ? { apiKey } : {}),
      ...(typeof body["model"] === "string" ? { model: body["model"] } : {}),
      stream: body["stream"] === true,
      toolNames: toolNamesOf(body["tools"]),
      lastUserHasToolResult: lastUserHasToolResult(body["messages"]),
      body,
    };

    if (!isMessages) {
      if (state.mode === "passthrough" && path.startsWith("/v1/")) {
        record({ ...base, reply: "passthrough" });
        return passthrough(request, url, rawBody);
      }
      record({ ...base, reply: "not_found" });
      return errorResponse(404, "not_found_error", `fake-anthropic: no route for ${request.method} ${path}`);
    }
    if (!apiKey) {
      record({ ...base, reply: "unauthorized" });
      return errorResponse(401, "authentication_error", "x-api-key header is required");
    }
    if (state.mode === "passthrough") {
      record({ ...base, reply: "passthrough" });
      return passthrough(request, url, rawBody);
    }
    if (rawBody && Object.keys(body).length === 0) {
      record({ ...base, reply: "bad_request" });
      return errorResponse(400, "invalid_request_error", "request body is not valid JSON");
    }

    if (path === "/v1/messages/count_tokens") {
      record({ ...base, reply: "count_tokens" });
      return json({ input_tokens: approxTokens([body["system"], body["messages"], body["tools"]]) });
    }

    const reply = scriptedReply(body);
    record({ ...base, reply: reply.kind });
    const message = { id: randomId("msg_01", 12), model: typeof body["model"] === "string" ? body["model"] : "claude-fake" };
    const usage = usageFor(body, reply.content);
    const headers = { "request-id": randomId("req_fake_", 12), "anthropic-organization-id": "fake-org" };

    if (body["stream"] === true) {
      return new Response(streamEvents(renderSse(message, reply, usage)), {
        headers: { ...headers, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
      });
    }
    return json(
      {
        ...messageEnvelope(message),
        content: reply.content.map(wireBlock),
        stop_reason: reply.stopReason,
        stop_sequence: null,
        stop_details: null,
        usage,
      },
      200,
      headers,
    );
  });
};
