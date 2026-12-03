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
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import {
  type Asked,
  bearer,
  type Fake,
  type FakeServer,
  isRecord,
  json,
  type JsonRecord,
  type ListenOptions,
  makeApp,
  parseRecord,
  randomId,
  type Reply as Response,
  route,
  startFake,
} from "./http.ts";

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
  readonly requests: ReadonlyArray<RecordedAnthropicRequest>;
  readonly mode: FakeAnthropicMode;
}

export interface FakeAnthropicOptions {
  readonly mode?: FakeAnthropicMode;
  /** Upstream for passthrough (default https://api.anthropic.com). */
  readonly upstreamUrl?: string;
  /** Real key for passthrough. */
  readonly apiKey?: Redacted.Redacted<string>;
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

const errorResponse = (status: number, type: string, message: string) =>
  Effect.map(randomId("req_fake_"), (request_id) => json({ type: "error", error: { type, message }, request_id }, status));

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

const scriptedReply = (body: JsonRecord, toolUseId: string): Reply => {
  const tools = toolNamesOf(body["tools"]);
  if (tools.length > 0) {
    if (tools.includes("Bash") && !lastUserHasToolResult(body["messages"])) {
      const long = JSON.stringify(body["messages"] ?? "").includes(LONG_TURN_TRIGGER);
      const sleep = SLEEP_TRIGGER.exec(lastUserText(body["messages"]));
      const input = long ? SCRIPTED_LONG_BASH_INPUT : sleep ? scriptedSleepBashInput(Number(sleep[1])) : SCRIPTED_BASH_INPUT;
      return {
        kind: "tool_use",
        stopReason: "tool_use",
        content: [{ type: "tool_use", id: toolUseId, name: "Bash", input }],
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
const usageFor = (body: JsonRecord, content: ReadonlyArray<ContentBlock>) => ({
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

const HOP_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "authorization",
  "x-api-key",
  "accept-encoding",
]);

const credential = (request: Asked["request"]): string | undefined =>
  request.headers["x-api-key"] || (/^Bearer\s/i.test(request.headers["authorization"] ?? "") ? bearer(request) : undefined);

const makeFakeAnthropic = (options: FakeAnthropicOptions) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const mode = options.mode ?? "scripted";
    const state = yield* Ref.make<FakeAnthropicState>({ requests: [], mode });
    const maxRecorded = options.maxRecorded ?? 500;
    const upstream = (options.upstreamUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");

    const record = (entry: RecordedAnthropicRequest) =>
      Ref.update(state, (current) => ({ ...current, requests: [...current.requests, entry].slice(-maxRecorded) }));

    const passthrough = ({ request, url }: Asked, rawBody: string) =>
      Effect.gen(function* () {
        if (options.apiKey === undefined) {
          return yield* errorResponse(500, "api_error", "fake-anthropic passthrough: ANTHROPIC_API_KEY is not set");
        }
        const kept = Object.entries(request.headers).filter(([name]) => !HOP_HEADERS.has(name));
        const base = request.method === "POST" ? HttpClientRequest.post : HttpClientRequest.get;
        const response = yield* client.execute(
          base(`${upstream}${url.pathname}${url.search}`).pipe(
            request.method === "POST"
              ? HttpClientRequest.bodyText(rawBody, request.headers["content-type"] ?? "application/json")
              : (same) => same,
            HttpClientRequest.setHeaders({ "anthropic-version": "2023-06-01", ...Object.fromEntries(kept) }),
            HttpClientRequest.setHeader("x-api-key", Redacted.value(options.apiKey)),
          ),
        );
        const { "content-encoding": _e, "content-length": _l, "transfer-encoding": _t, ...headers } = response.headers;
        return HttpServerResponse.stream(response.stream, { status: response.status, headers });
      }).pipe(
        Effect.catchTag("HttpClientError", (error) => errorResponse(502, "api_error", `fake-anthropic passthrough: ${error.message}`)),
      );

    const scripted = (body: JsonRecord) =>
      Effect.gen(function* () {
        const reply = scriptedReply(body, yield* randomId("toolu_01", 11));
        const message = {
          id: yield* randomId("msg_01"),
          model: typeof body["model"] === "string" ? body["model"] : "claude-fake",
        };
        const usage = usageFor(body, reply.content);
        const headers = { "request-id": yield* randomId("req_fake_"), "anthropic-organization-id": "fake-org" };
        const response: Response =
          body["stream"] === true
            ? HttpServerResponse.stream(Stream.fromIterable(renderSse(message, reply, usage)).pipe(Stream.rechunk(1), Stream.encodeText), {
                contentType: "text/event-stream; charset=utf-8",
                headers: { ...headers, "cache-control": "no-cache" },
              })
            : json(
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
        return { kind: reply.kind, response };
      });

    const handle = (asked: Asked) =>
      Effect.gen(function* () {
        const { request, url } = asked;
        const path = url.pathname;
        const apiKey = credential(request);
        const isMessages = request.method === "POST" && (path === "/v1/messages" || path === "/v1/messages/count_tokens");
        const rawBody = request.method === "POST" ? yield* request.text : "";
        const body = Option.getOrElse(parseRecord(rawBody), (): JsonRecord => ({}));
        const base = {
          at: new Date(yield* Clock.currentTimeMillis).toISOString(),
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
          if (mode === "passthrough" && path.startsWith("/v1/")) {
            yield* record({ ...base, reply: "passthrough" });
            return yield* passthrough(asked, rawBody);
          }
          yield* record({ ...base, reply: "not_found" });
          return yield* errorResponse(404, "not_found_error", `fake-anthropic: no route for ${request.method} ${path}`);
        }
        if (!apiKey) {
          yield* record({ ...base, reply: "unauthorized" });
          return yield* errorResponse(401, "authentication_error", "x-api-key header is required");
        }
        if (mode === "passthrough") {
          yield* record({ ...base, reply: "passthrough" });
          return yield* passthrough(asked, rawBody);
        }
        if (rawBody && Object.keys(body).length === 0) {
          yield* record({ ...base, reply: "bad_request" });
          return yield* errorResponse(400, "invalid_request_error", "request body is not valid JSON");
        }
        if (path === "/v1/messages/count_tokens") {
          yield* record({ ...base, reply: "count_tokens" });
          return json({ input_tokens: approxTokens([body["system"], body["messages"], body["tools"]]) });
        }
        const { kind, response } = yield* scripted(body);
        yield* record({ ...base, reply: kind });
        return response;
      });

    const app = yield* makeApp(
      [
        route("GET", "/__fake/requests", () => Effect.map(Ref.get(state), ({ requests }) => json(requests))),
        route("POST", "/__fake/reset", () =>
          Ref.update(state, (current) => ({ ...current, requests: [] })).pipe(Effect.as(json({ ok: true }))),
        ),
      ],
      handle,
    );
    return { app, state };
  });

export class AnthropicFake extends Context.Service<AnthropicFake, Fake<FakeAnthropicState>>()("@sortie/fakes/AnthropicFake") {}

/** The client is only used to pass requests through. */
export const layerAnthropicFake = (options: FakeAnthropicOptions = {}): Layer.Layer<AnthropicFake, never, HttpClient.HttpClient> =>
  Layer.effect(AnthropicFake, makeFakeAnthropic(options));

export const startFakeAnthropic = (options: FakeAnthropicOptions & ListenOptions = {}): FakeAnthropic =>
  startFake(makeFakeAnthropic(options).pipe(Effect.provide(FetchHttpClient.layer)), options, DEFAULT_ANTHROPIC_PORT).server;
