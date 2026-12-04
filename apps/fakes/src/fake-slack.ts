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
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import {
  bearer,
  type Fake,
  type FakeServer,
  json,
  type JsonRecord,
  type ListenOptions,
  makeApp,
  readRecord,
  type Reply,
  route,
  startFake,
  str,
} from "./http.ts";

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
  readonly messages: ReadonlyArray<FakeSlackMessage>;
  readonly calls: ReadonlyArray<{ readonly method: string; readonly body: JsonRecord }>;
  readonly statuses: ReadonlyMap<string, string>;
  readonly responses: ReadonlyArray<{ readonly id: string; readonly body: unknown }>;
  readonly failures: ReadonlyArray<FakeSlackFailure>;
  readonly lastTs: number;
}

export interface FakeSlackOptions {
  /** Reject other bearer tokens with `invalid_auth`; unset accepts any `xoxb-…`. */
  readonly botToken?: string;
}

export type FakeSlack = FakeServer<FakeSlackState>;

const STATUSES = ["processing", "active", "suspended", "closed"];
/** `text` past this is cut off by Slack. */
const MAX_TEXT = 40_000;

const error = (code: string) => json({ ok: false, error: code });

/** An answer, and the state after it. */
type Step = readonly [Reply, FakeSlackState];

const content = (body: JsonRecord) => {
  const text = str(body["text"]);
  return text === undefined && body["blocks"] === undefined
    ? undefined
    : { text: (text ?? "").slice(0, MAX_TEXT), ...(body["blocks"] === undefined ? {} : { blocks: body["blocks"] }) };
};

const add = (state: FakeSlackState, message: Omit<FakeSlackMessage, "ts" | "edits">): readonly [FakeSlackMessage, FakeSlackState] => {
  const lastTs = state.lastTs + 1;
  const added = { ...message, ts: `1700000000.${String(lastTs).padStart(6, "0")}`, edits: 0 };
  return [added, { ...state, lastTs, messages: [...state.messages, added] }];
};

const METHODS: Readonly<Record<string, (body: JsonRecord, state: FakeSlackState) => Step>> = {
  "chat.postMessage": (body, state) => {
    const channel = str(body["channel"]);
    const message = content(body);
    if (!channel) return [error("channel_not_found"), state];
    if (!message) return [error("no_text"), state];
    const thread = str(body["thread_ts"]);
    const [posted, next] = add(state, { channel, bot_id: "BFAKE", ...message, ...(thread ? { thread_ts: thread } : {}) });
    return [
      json({ ok: true, channel, ts: posted.ts, message: { type: "message", ...message, bot_id: "BFAKE", ts: posted.ts } }),
      next,
    ];
  },
  "chat.update": (body, state) => {
    const message = state.messages.find((m) => m.channel === body["channel"] && m.ts === body["ts"]);
    const next = content(body);
    if (!message) return [error("message_not_found"), state];
    if (!message.bot_id) return [error("cant_update_message"), state];
    if (!next) return [error("no_text"), state];
    const { blocks: _, ...rest } = message;
    const edited = { ...rest, ...next, edits: message.edits + 1 };
    return [
      json({ ok: true, channel: message.channel, ts: message.ts, text: next.text }),
      { ...state, messages: state.messages.map((other) => (other === message ? edited : other)) },
    ];
  },
  "agents.sessions.setStatus": (body, state) => {
    const channel = str(body["channel_id"]);
    const thread = str(body["thread_ts"]);
    const status = str(body["status"]);
    if (!channel) return [error("channel_not_found"), state];
    if (!thread) return [error("thread_ts_required"), state];
    if (!status || !STATUSES.includes(status)) return [error("invalid_arguments"), state];
    return [
      json({ ok: true, status, agent_status: status, title: str(body["title"]) ?? "" }),
      { ...state, statuses: new Map(state.statuses).set(`${channel}:${thread}`, status) },
    ];
  },
  "conversations.replies": (body, state) => {
    const { channel, ts } = body;
    const messages = state.messages.filter((m) => m.channel === channel && (m.ts === ts || m.thread_ts === ts));
    if (messages.length === 0) return [error("thread_not_found"), state];
    const limit = Number(body["limit"] ?? 1000);
    return [
      json({
        ok: true,
        messages: messages.slice(0, limit).map(({ channel: _c, edits: _e, ...message }) => ({ type: "message", ...message })),
        has_more: messages.length > limit,
      }),
      state,
    ];
  },
};

/** The first failure arranged for `method`, used once. */
const takeFailure = (state: FakeSlackState, method: string): readonly [FakeSlackFailure | undefined, FakeSlackState] => {
  const failure = state.failures.find((candidate) => candidate.method === method);
  const failures = state.failures.flatMap((other) =>
    other !== failure ? [other] : other.times > 1 ? [{ ...other, times: other.times - 1 }] : [],
  );
  return [failure, { ...state, failures }];
};

const answer = (state: FakeSlackState, method: string, body: JsonRecord): Step => {
  const [failure, next] = takeFailure(state, method);
  if (failure?.retryAfter !== undefined) {
    return [json({ ok: false, error: "ratelimited" }, 429, { "retry-after": String(failure.retryAfter) }), next];
  }
  if (failure) return [error(failure.error ?? "internal_error"), next];
  return METHODS[method]?.(body, next) ?? [error("unknown_method"), next];
};

const INITIAL: FakeSlackState = { messages: [], calls: [], statuses: new Map(), responses: [], failures: [], lastTs: 0 };

const makeFakeSlack = (options: FakeSlackOptions) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(INITIAL);
    const accepts = (token: string) => (options.botToken ? token === options.botToken : token.startsWith("xoxb-"));

    const app = yield* makeApp(
      [
        route("*", "/api/:method", ({ request, url, params }) =>
          Effect.gen(function* () {
            const method = params["method"] ?? "";
            if (!(method in METHODS)) return error("unknown_method");
            const isRead = method === "conversations.replies";
            if (request.method !== (isRead ? "GET" : "POST")) return json({ ok: false, error: "invalid_post_type" }, 400);
            const body = isRead ? Object.fromEntries(url.searchParams) : yield* readRecord(request);
            yield* Ref.update(state, (current) => ({ ...current, calls: [...current.calls, { method, body }] }));
            const token = bearer(request);
            if (!token) return error("not_authed");
            if (!accepts(token)) return error("invalid_auth");
            if (method === "chat.postMessage") {
              yield* Effect.logInfo(`[fake-slack] ${String(body["channel"])}: ${String(body["text"] ?? "").slice(0, 200)}`);
            }
            return yield* Ref.modify(state, (current) => answer(current, method, body));
          }),
        ),
        route("POST", "/commands/:id", ({ request, params }) =>
          readRecord(request).pipe(
            Effect.flatMap((body) =>
              Ref.update(state, (current) => ({ ...current, responses: [...current.responses, { id: params["id"] ?? "", body }] })),
            ),
            Effect.as(HttpServerResponse.text("ok")),
          ),
        ),
        route("GET", "/__fake/messages", ({ url }) => {
          const channel = url.searchParams.get("channel");
          return Effect.map(Ref.get(state), ({ messages }) => json(channel ? messages.filter((m) => m.channel === channel) : messages));
        }),
        route("POST", "/__fake/messages", ({ request }) =>
          Effect.gen(function* () {
            const body = yield* readRecord(request);
            const thread = str(body["thread_ts"]);
            const { ts } = yield* Ref.modify(state, (current) =>
              add(current, {
                channel: str(body["channel"]) ?? "CFAKE",
                user: str(body["user"]) ?? "UFAKE",
                text: str(body["text"]) ?? "",
                ...(thread ? { thread_ts: thread } : {}),
              }),
            );
            return json({ ts });
          }),
        ),
        route("GET", "/__fake/calls", () => Effect.map(Ref.get(state), ({ calls }) => json(calls))),
        route("GET", "/__fake/statuses", () => Effect.map(Ref.get(state), ({ statuses }) => json(Object.fromEntries(statuses)))),
        route("GET", "/__fake/responses", () => Effect.map(Ref.get(state), ({ responses }) => json(responses))),
        route("POST", "/__fake/fail", ({ request }) =>
          Effect.gen(function* () {
            const body = yield* readRecord(request);
            const method = str(body["method"]);
            if (!method) return json({ error: "method is required" }, 400);
            const code = str(body["error"]);
            const failure: FakeSlackFailure = {
              method,
              times: typeof body["times"] === "number" ? body["times"] : 1,
              ...(code ? { error: code } : {}),
              ...(typeof body["retryAfter"] === "number" ? { retryAfter: body["retryAfter"] } : {}),
            };
            yield* Ref.update(state, (current) => ({ ...current, failures: [...current.failures, failure] }));
            return json({ ok: true });
          }),
        ),
        route("POST", "/__fake/reset", () =>
          // Timestamps never repeat.
          Ref.update(state, ({ lastTs }) => ({ ...INITIAL, lastTs })).pipe(Effect.as(json({ ok: true }))),
        ),
      ],
      () => Effect.succeed(error("unknown_method")),
    );
    return { app, state };
  });

export class SlackFake extends Context.Service<SlackFake, Fake<FakeSlackState>>()("@sortie/fakes/SlackFake") {}

export const layerSlackFake = (options: FakeSlackOptions = {}): Layer.Layer<SlackFake> =>
  Layer.effect(SlackFake, makeFakeSlack(options));

export const startFakeSlack = (options: FakeSlackOptions & ListenOptions = {}): FakeSlack =>
  startFake(makeFakeSlack(options), options, DEFAULT_SLACK_PORT).server;
