/**
 * Which tools a session sees and calls. Calls are read strictly: a message two
 * JSON parsers could read differently is refused rather than interpreted.
 */
import { isMcpToolAllowed, type McpDecision, type McpServerSpec } from "@sortie/core";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { McpRequestInvalid } from "./Errors.ts";

export interface ToolPolicy {
  readonly spec: McpServerSpec;
  readonly agentAllow: ReadonlyArray<string> | undefined;
}

/** Nothing is hidden from this session: messages pass unfiltered. */
export const isUnrestricted = ({ spec, agentAllow }: ToolPolicy): boolean =>
  spec.allowTools === undefined && spec.denyTools.length === 0 && agentAllow === undefined;

/** The names MCP allows; anything else could be normalised into another name upstream. */
const TOOL_NAME = /^[A-Za-z0-9_./-]{1,128}$/;

/** An allow list is exact; a deny list also holds against a server that ignores case. */
export const isAllowed = (policy: ToolPolicy, tool: string): boolean =>
  isUnrestricted(policy) ||
  (TOOL_NAME.test(tool) &&
    isMcpToolAllowed(policy.spec, policy.agentAllow, tool) &&
    !policy.spec.denyTools.some((denied) => denied.toLowerCase() === tool.toLowerCase()));

export const NOT_ALLOWED = -32001;

export interface RpcError {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly error: { readonly code: number; readonly message: string };
}

export const rpcError = (id: RpcError["id"], code: number, message: string): RpcError => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

/** One `tools/call` of the body; `denied` when the body is refused because of it or of another. */
export interface Call {
  readonly tool: string;
  readonly decision: McpDecision;
}

export type Decision =
  | { readonly _tag: "Forward"; readonly calls: ReadonlyArray<Call> }
  /** `reply` is absent when nothing in the body expects an answer. */
  | { readonly _tag: "Deny"; readonly calls: ReadonlyArray<Call>; readonly reply: RpcError | ReadonlyArray<RpcError> | undefined };

const Message = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
});
type Message = typeof Message.Type;

const ToolCall = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optionalKey(Schema.Unknown),
  _meta: Schema.optionalKey(Schema.Unknown),
  task: Schema.optionalKey(Schema.Unknown),
});

const Batch = Schema.NonEmptyArray(Message);

const strict = { onExcessProperty: "error" } as const;
const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeBody = Schema.decodeUnknownOption(Batch, strict);
const decodeName = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));
const decodeToolCall = Schema.decodeUnknownOption(ToolCall, strict);

/** Does any object of this (valid) JSON text name a key twice, escapes included? */
export const hasDuplicateKey = (text: string): boolean => {
  const open: Array<Set<string> | undefined> = [];
  const token = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]]/g;
  const colon = /[ \t\r\n]*:/y;
  for (let match = token.exec(text); match !== null; match = token.exec(text)) {
    const value = match[0];
    if (value === "{") open.push(new Set());
    else if (value === "[") open.push(undefined);
    else if (value === "}" || value === "]") open.pop();
    else {
      const keys = open.at(-1);
      colon.lastIndex = token.lastIndex;
      if (keys === undefined || !colon.test(text)) continue;
      const key = Option.getOrElse(parseJson(value), () => value);
      if (typeof key !== "string" || keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
};

const METHOD = /^[a-z]+(?:\/[A-Za-z_]+)*$/;
const TOOLS_CALL = "tools/call";

const isEnvelope = (message: Message): boolean => {
  const answers = Number("result" in message) + Number("error" in message);
  return message.method === undefined
    ? answers === 1 && message.id !== undefined && !("params" in message)
    : answers === 0;
};

const invalid = (reason: McpRequestInvalid["reason"]) => Result.fail(new McpRequestInvalid({ reason }));

export const inspect = (policy: ToolPolicy, text: string): Result.Result<Decision, McpRequestInvalid> => {
  const json = parseJson(text);
  if (Option.isNone(json)) return invalid("json");
  if (hasDuplicateKey(text)) return invalid("duplicate-key");
  const batch = Array.isArray(json.value);
  const body = decodeBody(batch ? json.value : [json.value]);
  if (Option.isNone(body)) return invalid("envelope");
  const messages: ReadonlyArray<Message> = body.value;
  if (!messages.every(isEnvelope)) return invalid("envelope");

  const called: Array<string> = [];
  const callsAs = (decision: McpDecision): ReadonlyArray<Call> => called.map((tool) => ({ tool, decision }));
  if (isUnrestricted(policy)) {
    for (const message of messages) {
      if (message.method?.toLowerCase() === TOOLS_CALL) {
        called.push(Option.match(decodeName(message.params), { onNone: () => "(unreadable)", onSome: ({ name }) => name }));
      }
    }
    return Result.succeed({ _tag: "Forward", calls: callsAs("allowed") });
  }

  const denied = new Set<Message>();
  for (const message of messages) {
    if (message.method === undefined) continue;
    if (!METHOD.test(message.method)) return invalid("method");
    if (message.method !== TOOLS_CALL) {
      if (message.method.toLowerCase() === TOOLS_CALL) return invalid("method");
      continue;
    }
    const call = decodeToolCall(message.params);
    if (Option.isNone(call)) return invalid("tool-call");
    called.push(call.value.name);
    if (!isAllowed(policy, call.value.name)) denied.add(message);
  }
  if (denied.size === 0) return Result.succeed({ _tag: "Forward", calls: callsAs("allowed") });

  const replies = messages.flatMap((message) =>
    message.method === undefined || message.id === undefined
      ? []
      : [
          rpcError(
            message.id,
            NOT_ALLOWED,
            denied.has(message) ? "tool not allowed for this agent" : "batch refused: it calls a tool that is not allowed",
          ),
        ],
  );
  return Result.succeed({ _tag: "Deny", calls: callsAs("denied"), reply: batch && replies.length > 0 ? replies : replies[0] });
};

const ListResult = Schema.Struct({ result: Schema.Struct({ tools: Schema.Unknown }) });
const isListResult = Schema.is(ListResult);
const isToolEntry = Schema.is(Schema.Struct({ name: Schema.String }));

/** Any answer with `result.tools` is filtered: a resumed stream may replay one unasked. */
const filterMessage = (policy: ToolPolicy, message: unknown): unknown =>
  isListResult(message)
    ? {
        ...message,
        result: {
          ...message.result,
          tools: Array.isArray(message.result.tools)
            ? message.result.tools.filter((tool) => isToolEntry(tool) && isAllowed(policy, tool.name))
            : [],
        },
      }
    : message;

/** The upstream's JSON text as this session may see it; `None` when it is not JSON. */
export const filterText = (policy: ToolPolicy, text: string): Option.Option<string> =>
  Option.map(parseJson(text), (json) =>
    Array.isArray(json)
      ? json.some(isListResult)
        ? JSON.stringify(json.map((message) => filterMessage(policy, message)))
        : text
      : isListResult(json)
        ? JSON.stringify(filterMessage(policy, json))
        : text,
  );
