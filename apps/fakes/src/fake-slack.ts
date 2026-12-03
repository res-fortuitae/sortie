/**
 * Fake Slack: the Web API methods the Slack integration calls, and inspection
 * endpoints for tests and humans. `SLACK_API_URL=<url>/api`.
 *
 *   POST /api/chat.postMessage | chat.update | agents.sessions.setStatus
 *   GET  /api/conversations.replies
 *   POST /commands/:id               a slash command's response_url
 *   GET  /__fake/messages?channel=…  posted (and edited) messages
 *   GET  /__fake/calls               every API call received
 *   GET  /__fake/statuses            agent session status per channel:thread_ts
 *   GET  /__fake/responses           what was sent to response_urls
 *   POST /__fake/messages            add a human's message {channel, user, text, thread_ts?} → {ts}
 *   POST /__fake/fail                {method, error?, retryAfter?, times?}: fail the next calls
 *   POST /__fake/reset
 */
import { bearer, json, serve, type FakeServer, type ListenOptions } from "./http.ts";

export const DEFAULT_SLACK_PORT = 4104;

export interface FakeSlackMessage {
  readonly channel: string;
  readonly ts: string;
  readonly thread_ts?: string;
  readonly user?: string;
  readonly bot_id?: string;
  readonly text: string;
  readonly blocks?: unknown;
  readonly edits: number;
}

export interface FakeSlackFailure {
  readonly method: string;
  /** An `ok: false` error; with `retryAfter` (seconds) an HTTP 429 instead. */
  readonly error?: string;
  readonly retryAfter?: number;
  readonly times: number;
}

export interface FakeSlackState {
  messages: FakeSlackMessage[];
  calls: Array<{ readonly method: string; readonly body: Record<string, unknown> }>;
  statuses: Map<string, string>;
  responses: Array<{ readonly id: string; readonly body: unknown }>;
  failures: FakeSlackFailure[];
  lastTs: number;
}

export interface FakeSlackOptions extends ListenOptions {
  /** Reject other bearer tokens with `invalid_auth`; unset accepts any `xoxb-…`. */
  readonly botToken?: string;
}

export type FakeSlack = FakeServer<FakeSlackState>;

const STATUSES = ["processing", "active", "suspended", "closed"];
/** `text` past this is cut off by Slack. */
const MAX_TEXT = 40_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const error = (code: string) => json({ ok: false, error: code });

const readRecord = async (request: Request): Promise<Record<string, unknown>> => {
  const body: unknown = await request.json().catch(() => ({}));
  return isRecord(body) ? body : {};
};

export const startFakeSlack = (options: FakeSlackOptions = {}): FakeSlack => {
  const state: FakeSlackState = { messages: [], calls: [], statuses: new Map(), responses: [], failures: [], lastTs: 0 };

  const nextTs = () => {
    state.lastTs += 1;
    return `1700000000.${String(state.lastTs).padStart(6, "0")}`;
  };
  const find = (channel: string | undefined, ts: string | undefined) =>
    state.messages.findIndex((message) => message.channel === channel && message.ts === ts);

  const takeFailure = (method: string): FakeSlackFailure | undefined => {
    const failure = state.failures.find((candidate) => candidate.method === method);
    if (failure) {
      state.failures = state.failures.flatMap((other) =>
        other !== failure ? [other] : other.times > 1 ? [{ ...other, times: other.times - 1 }] : [],
      );
    }
    return failure;
  };

  const add = (message: Omit<FakeSlackMessage, "ts" | "edits">): FakeSlackMessage => {
    const added = { ...message, ts: nextTs(), edits: 0 };
    state.messages.push(added);
    return added;
  };

  const content = (body: Record<string, unknown>) => {
    const text = str(body["text"]);
    return text === undefined && body["blocks"] === undefined
      ? undefined
      : { text: (text ?? "").slice(0, MAX_TEXT), ...(body["blocks"] === undefined ? {} : { blocks: body["blocks"] }) };
  };

  const methods: Record<string, (body: Record<string, unknown>) => Response> = {
    "chat.postMessage": (body) => {
      const channel = str(body["channel"]);
      const message = content(body);
      if (!channel) return error("channel_not_found");
      if (!message) return error("no_text");
      const thread = str(body["thread_ts"]);
      const posted = add({ channel, bot_id: "B_FAKE", ...message, ...(thread ? { thread_ts: thread } : {}) });
      console.log(`[fake-slack] ${channel}${thread ? ` ${thread}` : ""}: ${message.text.slice(0, 200)}`);
      return json({ ok: true, channel, ts: posted.ts, message: { type: "message", ...message, bot_id: "B_FAKE", ts: posted.ts } });
    },
    "chat.update": (body) => {
      const index = find(str(body["channel"]), str(body["ts"]));
      const message = state.messages[index];
      const next = content(body);
      if (!message) return error("message_not_found");
      if (!message.bot_id) return error("cant_update_message");
      if (!next) return error("no_text");
      const { blocks: _, ...rest } = message;
      state.messages[index] = { ...rest, ...next, edits: message.edits + 1 };
      return json({ ok: true, channel: message.channel, ts: message.ts, text: next.text });
    },
    "agents.sessions.setStatus": (body) => {
      const channel = str(body["channel_id"]);
      const thread = str(body["thread_ts"]);
      const status = str(body["status"]);
      if (!channel) return error("channel_not_found");
      if (!thread) return error("thread_ts_required");
      if (!status || !STATUSES.includes(status)) return error("invalid_arguments");
      state.statuses.set(`${channel}:${thread}`, status);
      return json({ ok: true, status, agent_status: status, title: str(body["title"]) ?? "" });
    },
    "conversations.replies": (body) => {
      const channel = str(body["channel"]);
      const ts = str(body["ts"]);
      const messages = state.messages.filter((m) => m.channel === channel && (m.ts === ts || m.thread_ts === ts));
      if (messages.length === 0) return error("thread_not_found");
      const limit = Number(body["limit"] ?? 1000);
      return json({
        ok: true,
        messages: messages.slice(0, limit).map(({ channel: _c, edits: _e, ...message }) => ({ type: "message", ...message })),
        has_more: messages.length > limit,
      });
    },
  };

  const call = async (request: Request, url: URL, method: string): Promise<Response> => {
    const handler = methods[method];
    if (!handler) return error("unknown_method");
    const isRead = method === "conversations.replies";
    if (request.method !== (isRead ? "GET" : "POST")) return json({ ok: false, error: "invalid_post_type" }, 400);
    const body = isRead ? Object.fromEntries(url.searchParams) : await readRecord(request);
    state.calls.push({ method, body });
    const token = bearer(request);
    if (!token) return error("not_authed");
    if (options.botToken ? token !== options.botToken : !token.startsWith("xoxb-")) return error("invalid_auth");
    const failure = takeFailure(method);
    if (failure?.retryAfter !== undefined) {
      return json({ ok: false, error: "ratelimited" }, 429, { "retry-after": String(failure.retryAfter) });
    }
    return failure ? error(failure.error ?? "internal_error") : handler(body);
  };

  return serve(options, DEFAULT_SLACK_PORT, state, async (request) => {
    const url = new URL(request.url);
    const method = /^\/api\/([\w.]+)$/.exec(url.pathname)?.[1];
    if (method) return call(request, url, method);
    const response = /^\/commands\/([\w-]+)$/.exec(url.pathname)?.[1];
    if (response && request.method === "POST") {
      state.responses.push({ id: response, body: await readRecord(request) });
      return new Response("ok");
    }
    switch (`${request.method} ${url.pathname}`) {
      case "GET /__fake/messages": {
        const channel = url.searchParams.get("channel");
        return json(channel ? state.messages.filter((m) => m.channel === channel) : state.messages);
      }
      case "POST /__fake/messages": {
        const body = await readRecord(request);
        const thread = str(body["thread_ts"]);
        const added = add({
          channel: str(body["channel"]) ?? "C_FAKE",
          user: str(body["user"]) ?? "U_FAKE",
          text: str(body["text"]) ?? "",
          ...(thread ? { thread_ts: thread } : {}),
        });
        return json({ ts: added.ts });
      }
      case "GET /__fake/calls":
        return json(state.calls);
      case "GET /__fake/statuses":
        return json(Object.fromEntries(state.statuses));
      case "GET /__fake/responses":
        return json(state.responses);
      case "POST /__fake/fail": {
        const body = await readRecord(request);
        const failing = str(body["method"]);
        if (!failing) return json({ error: "method is required" }, 400);
        const code = str(body["error"]);
        state.failures.push({
          method: failing,
          times: typeof body["times"] === "number" ? body["times"] : 1,
          ...(code ? { error: code } : {}),
          ...(typeof body["retryAfter"] === "number" ? { retryAfter: body["retryAfter"] } : {}),
        });
        return json({ ok: true });
      }
      case "POST /__fake/reset":
        state.messages = [];
        state.calls = [];
        state.statuses.clear();
        state.responses = [];
        state.failures = [];
        return json({ ok: true });
      default:
        return error("unknown_method");
    }
  });
};
