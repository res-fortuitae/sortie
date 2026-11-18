/**
 * The fake Anthropic Messages API driven by the OFFICIAL `@anthropic-ai/sdk`
 * (v1.10): streaming (`messages.stream` → `finalMessage()`) and non-streaming
 * (`messages.create`) for every scripted reply, plus `messages.countTokens`.
 * The SDK's stream accumulator must rebuild exactly the message the
 * non-streaming endpoint returns (modulo `id`), with no errors and the event
 * order the SDK expects.
 *
 * Every request also goes through the control plane's real header rewrite
 * (`upstreamLlmHeaders` in apps/control-plane/src/LlmProxy.ts, loaded at
 * runtime — it is outside this package's tsc project), so the SDK's
 * `anthropic-version` / `anthropic-beta` survive and `x-api-key` is swapped.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import type {
  Message,
  MessageCreateParamsNonStreaming,
  MessageDeltaUsage,
  RawMessageDeltaEvent,
  RawMessageStreamEvent,
  TextBlock,
  ToolUseBlock,
  Usage,
} from "@anthropic-ai/sdk/resources/messages";
import { SCRIPTED_BASH_INPUT, SCRIPTED_FINAL_TEXT, startFakeAnthropic, type FakeAnthropic } from "../src/index.ts";

interface LlmProxyModule {
  readonly upstreamLlmHeaders: (incoming: Headers, realKey: string) => Headers;
  readonly sessionTokenFrom: (headers: Headers) => string | undefined;
}
const proxy = (await import(
  new URL("../../control-plane/src/LlmProxy.ts", import.meta.url).href
)) as LlmProxyModule;

const SESSION_TOKEN = "sortie_session_bearer";
const REAL_KEY = "sk-ant-real-key";
const BETA = "fine-grained-tool-streaming-2025-05-14";

let fake: FakeAnthropic;
/** Headers as the SDK sent them (to the Worker) and as forwarded upstream (to the fake). */
const seen: Array<{ readonly sdk: Headers; readonly upstream: Headers }> = [];
let client: Anthropic;

// Emulates the Worker hop: `${worker}/llm/<key>` → rewrite headers → fake.
const workerFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  expect(url.pathname.startsWith("/llm/sess-1/v1/")).toBe(true);
  expect(proxy.sessionTokenFrom(request.headers)).toBe(SESSION_TOKEN);
  const upstream = proxy.upstreamLlmHeaders(request.headers, REAL_KEY);
  seen.push({ sdk: new Headers(request.headers), upstream });
  return fetch(`${fake.url}${url.pathname.replace(/^\/llm\/sess-1/, "")}${url.search}`, {
    method: request.method,
    headers: upstream,
    body: await request.text(),
  });
};

beforeAll(() => {
  fake = startFakeAnthropic({ port: 0, hostname: "127.0.0.1" });
  client = new Anthropic({
    apiKey: SESSION_TOKEN,
    baseURL: "http://worker.test/llm/sess-1",
    fetch: workerFetch as typeof fetch,
    maxRetries: 0,
    defaultHeaders: { "anthropic-beta": BETA },
  });
});
afterAll(() => fake.stop());

/** Claude Code-style credentials: `x-api-key` header (no `Authorization`), version 2023-06-01. */
const xApiKeyClient = () =>
  new Anthropic({
    apiKey: null,
    authToken: null,
    baseURL: "http://worker.test/llm/sess-1",
    fetch: workerFetch as typeof fetch,
    maxRetries: 0,
    defaultHeaders: { "x-api-key": SESSION_TOKEN, authorization: null, "anthropic-version": "2023-06-01", "anthropic-beta": BETA },
  });

// ---------------------------------------------------------------------------
// Required (non-optional) properties of the SDK's response types. The
// `Exhaustive` checks make `tsc -b apps/fakes` fail if an SDK upgrade adds a
// required field the list (and therefore the runtime check) does not cover.
// ---------------------------------------------------------------------------

type RequiredKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? never : K }[keyof T];
type Exhaustive<T, L extends ReadonlyArray<keyof T>> = Exclude<RequiredKeys<T>, L[number]> extends never ? true : never;

const MESSAGE_KEYS = [
  "id", "type", "role", "model", "content", "container", "diagnostics",
  "stop_reason", "stop_sequence", "stop_details", "usage",
] as const satisfies ReadonlyArray<keyof Message>;
const USAGE_KEYS = [
  "input_tokens", "output_tokens", "cache_creation", "cache_creation_input_tokens", "cache_read_input_tokens",
  "inference_geo", "output_tokens_details", "server_tool_use", "service_tier", "speed",
] as const satisfies ReadonlyArray<keyof Usage>;
const TEXT_KEYS = ["type", "text", "citations"] as const satisfies ReadonlyArray<keyof TextBlock>;
const TOOL_USE_KEYS = ["type", "id", "name", "input", "caller"] as const satisfies ReadonlyArray<keyof ToolUseBlock>;
const DELTA_USAGE_KEYS = [
  "input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens",
  "output_tokens_details", "server_tool_use",
] as const satisfies ReadonlyArray<keyof MessageDeltaUsage>;
const DELTA_KEYS = ["stop_reason", "stop_sequence", "stop_details", "container"] as const satisfies ReadonlyArray<
  keyof RawMessageDeltaEvent.Delta
>;
export const _exhaustive: [
  Exhaustive<Message, typeof MESSAGE_KEYS>,
  Exhaustive<Usage, typeof USAGE_KEYS>,
  Exhaustive<TextBlock, typeof TEXT_KEYS>,
  Exhaustive<ToolUseBlock, typeof TOOL_USE_KEYS>,
  Exhaustive<MessageDeltaUsage, typeof DELTA_USAGE_KEYS>,
  Exhaustive<RawMessageDeltaEvent.Delta, typeof DELTA_KEYS>,
] = [true, true, true, true, true, true];

const missing = (value: unknown, keys: ReadonlyArray<string>, at: string): string[] =>
  typeof value === "object" && value !== null
    ? keys.filter((k) => !(k in value) || (value as Record<string, unknown>)[k] === undefined).map((k) => `${at}.${k}`)
    : [`${at}: not an object`];

/** Every SDK-required property is present (null allowed, undefined/missing not). */
const messageShapeErrors = (m: unknown, at = "message"): string[] => {
  const errors = missing(m, MESSAGE_KEYS, at);
  const msg = m as { usage?: unknown; content?: unknown[] };
  errors.push(...missing(msg.usage, USAGE_KEYS, `${at}.usage`));
  (msg.content ?? []).forEach((block, i) => {
    const type = (block as { type?: unknown }).type;
    errors.push(...missing(block, type === "text" ? TEXT_KEYS : TOOL_USE_KEYS, `${at}.content[${i}]`));
  });
  return errors;
};

const bashTool = {
  name: "Bash",
  description: "Run a shell command",
  input_schema: {
    type: "object" as const,
    properties: { command: { type: "string" }, description: { type: "string" } },
    required: ["command"],
  },
};

const turn1: MessageCreateParamsNonStreaming = {
  model: "claude-sonnet-4-5",
  max_tokens: 1024,
  tools: [bashTool],
  messages: [{ role: "user", content: "Append a line to AGENT_CHANGES.md" }],
};
const turn2 = (toolUseId: string): MessageCreateParamsNonStreaming => ({
  ...turn1,
  messages: [
    ...turn1.messages,
    { role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "Bash", input: SCRIPTED_BASH_INPUT }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "M AGENT_CHANGES.md" }] },
  ],
});
const smallModel: MessageCreateParamsNonStreaming = {
  model: "claude-haiku-4-5",
  max_tokens: 64,
  system: "Generate a short title for this coding session.",
  messages: [{ role: "user", content: "Append a line to AGENT_CHANGES.md" }],
};

/** Streams `params` and checks the raw event sequence the SDK saw. */
const streamed = async (params: MessageCreateParamsNonStreaming) => {
  const events: RawMessageStreamEvent[] = [];
  const stream = client.messages.stream(params);
  stream.on("streamEvent", (e) => void events.push(structuredClone(e)));
  const errors: unknown[] = [];
  stream.on("error", (e) => void errors.push(e));
  const final = await stream.finalMessage();
  expect(errors).toEqual([]);

  // Event grammar: message_start (ping)* (content_block_start delta* content_block_stop)+ message_delta message_stop
  const types = events.map((e) => e.type);
  expect(types[0]).toBe("message_start");
  expect(types.at(-2)).toBe("message_delta");
  expect(types.at(-1)).toBe("message_stop");
  let open = -1;
  let nextIndex = 0;
  for (const e of events) {
    if (e.type === "content_block_start") {
      expect(open).toBe(-1);
      expect(e.index).toBe(nextIndex);
      open = e.index;
      if (e.content_block.type === "tool_use") expect(e.content_block.input).toEqual({});
      if (e.content_block.type === "text") expect(e.content_block.text).toBe("");
    } else if (e.type === "content_block_delta") {
      expect(e.index).toBe(open);
    } else if (e.type === "content_block_stop") {
      expect(e.index).toBe(open);
      open = -1;
      nextIndex++;
    }
  }
  expect(open).toBe(-1);
  const delta = events.at(-2) as RawMessageDeltaEvent;
  expect([...missing(delta.delta, DELTA_KEYS, "message_delta.delta"), ...missing(delta.usage, DELTA_USAGE_KEYS, "message_delta.usage")]).toEqual([]);
  for (const e of events) {
    if (e.type === "content_block_start") {
      const keys = e.content_block.type === "text" ? TEXT_KEYS : TOOL_USE_KEYS;
      expect(missing(e.content_block, keys, `content_block_start[${e.index}]`)).toEqual([]);
    }
  }
  expect(messageShapeErrors(final, "finalMessage")).toEqual([]);
  const start = events[0] as Extract<RawMessageStreamEvent, { type: "message_start" }>;
  expect(messageShapeErrors(start.message, "message_start.message")).toEqual([]);
  expect(start.message.content).toEqual([]);
  expect(start.message.stop_reason).toBeNull();
  expect(typeof start.message.usage.input_tokens).toBe("number");
  return { final, events };
};

/**
 * Comparable form: drops `id`s (the fake mints fresh message / tool_use ids per
 * request) and the SDK's own client-side additions (`parsed_output`, added by
 * the stream helper's `maybeParseMessage`; the accumulator's partial-JSON buffer).
 */
const normalize = (m: Message): unknown =>
  JSON.parse(
    JSON.stringify(m, (key, value: unknown) =>
      key === "parsed_output" || key === "__json_buf" ? undefined : key === "id" ? "<id>" : value,
    ),
  );

/** Same request, non-streaming; the streamed accumulation must match it exactly (but `id`). */
const bothWays = async (params: MessageCreateParamsNonStreaming) => {
  const { final } = await streamed(params);
  const created: Message = await client.messages.create(params);
  expect(messageShapeErrors(created, "create")).toEqual([]);
  expect(normalize(final)).toEqual(normalize(created));
  expect(final.id).toMatch(/^msg_/);
  return created;
};

describe("official SDK against the fake", () => {
  test("turn 1: tool_use (input_json_delta → parsed input), stop_reason tool_use", async () => {
    const message = await bothWays(turn1);
    expect(message.stop_reason).toBe("tool_use");
    expect(message.content).toHaveLength(1);
    const block = message.content[0]!;
    expect(block.type).toBe("tool_use");
    if (block.type !== "tool_use") throw new Error("unreachable");
    expect(block.name).toBe("Bash");
    expect(block.input).toEqual(SCRIPTED_BASH_INPUT);
    expect(block.id).toMatch(/^toolu_/);
    expect(message.usage.output_tokens).toBeGreaterThan(1);
  });

  test("turn 2: tool_result → final text, end_turn", async () => {
    const first = await client.messages.create(turn1);
    const toolUse = first.content.find((b) => b.type === "tool_use");
    if (toolUse?.type !== "tool_use") throw new Error("no tool_use");
    const message = await bothWays(turn2(toolUse.id));
    expect(message.stop_reason).toBe("end_turn");
    expect(message.content).toEqual([{ type: "text", text: SCRIPTED_FINAL_TEXT, citations: null }]);
    const { final } = await streamed(turn2(toolUse.id));
    // `stream.on("text")`-style accumulation produced the same string.
    expect(final.content[0]?.type === "text" ? final.content[0].text : "").toBe(SCRIPTED_FINAL_TEXT);
  });

  test("no-tools small-model reply", async () => {
    const message = await bothWays(smallModel);
    expect(message.stop_reason).toBe("end_turn");
    expect(message.content[0]).toMatchObject({ type: "text", text: "Fake agent task" });
    expect(message.model).toBe("claude-haiku-4-5");
  });

  test("x-api-key credential style: streaming + non-streaming identical", async () => {
    const alt = xApiKeyClient();
    const final = await alt.messages.stream(turn1).finalMessage();
    const created = await alt.messages.create(turn1);
    expect(normalize(final)).toEqual(normalize(created));
    expect(created.stop_reason).toBe("tool_use");
  });

  test("messages.countTokens", async () => {
    const count = await client.messages.countTokens({
      model: turn1.model,
      messages: turn1.messages,
      tools: turn1.tools!,
    });
    expect(Object.keys(count)).toEqual(["input_tokens"]);
    expect(count.input_tokens).toBeGreaterThan(0);
  });

  test("API errors surface as SDK error classes", async () => {
    const bare = new Anthropic({ apiKey: "x", baseURL: fake.url, maxRetries: 0 });
    const err = await bare.models.list().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Anthropic.NotFoundError);
    const noKey = new Anthropic({ apiKey: null, authToken: null, baseURL: fake.url, maxRetries: 0, defaultHeaders: { "x-api-key": null, authorization: null } });
    const unauth = await noKey.messages.create(smallModel).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(unauth).toBeInstanceOf(Anthropic.AuthenticationError);
  });

  test("headers survive the control plane's proxy rewrite", () => {
    expect(seen.length).toBeGreaterThan(5);
    const styles = new Set(seen.map(({ sdk }) => (sdk.has("x-api-key") ? "x-api-key" : "authorization")));
    expect([...styles].sort()).toEqual(["authorization", "x-api-key"]);
    expect(new Set(seen.map(({ sdk }) => sdk.get("anthropic-version")))).toEqual(new Set(["2026-10-21", "2023-06-01"]));
    for (const { sdk, upstream } of seen) {
      // What the SDK sends. v1.10 puts `apiKey` in `Authorization: Bearer`
      // (client.mjs `apiKeyAuth`) and pins `anthropic-version: 2026-10-21`;
      // Claude Code / older SDKs send `x-api-key` + `2023-06-01`. Both are covered.
      const credential = sdk.get("x-api-key") ?? sdk.get("authorization")?.replace(/^Bearer /, "");
      expect(credential).toBe(SESSION_TOKEN);
      expect(proxy.sessionTokenFrom(sdk)).toBe(SESSION_TOKEN);
      expect(sdk.get("anthropic-version")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(sdk.get("anthropic-beta")).toBe(BETA);
      // What the proxy forwards.
      expect(upstream.get("x-api-key")).toBe(REAL_KEY);
      expect(upstream.get("authorization")).toBeNull();
      expect(upstream.get("anthropic-version")).toBe(sdk.get("anthropic-version"));
      expect(upstream.get("anthropic-beta")).toBe(BETA);
      expect(upstream.get("content-type")).toBe(sdk.get("content-type"));
      // SDK telemetry headers pass through unchanged.
      for (const [name, value] of sdk) {
        if (name.startsWith("x-stainless-")) expect(upstream.get(name)).toBe(value);
      }
    }
    // The fake (standing in for api.anthropic.com) only ever saw the real key.
    const keys = new Set(fake.state.requests.filter((r) => r.path.startsWith("/v1/messages")).map((r) => r.apiKey));
    expect([...keys].filter((k) => k !== "x" && k !== undefined)).toEqual([REAL_KEY]);
  });
});
