/**
 * Board's Slack app: signed Events API intake (mentions, direct messages, thread replies) and threaded replies.
 * Only allowlisted users in allowlisted workspaces are owner instructions; everything else is ignored. The webhook
 * only verifies and persists the message (keyed by its channel and timestamp, so Slack's retries are harmless); a
 * leased drain decides its outcome through the shared conversation core and delivers the reply it owes.
 */
import type { Board } from "@vercel/board";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { SlackConfig } from "./Config.ts";
import { repositoryIn as repositoryNamed, type Outcome } from "./Conversation.ts";
import { classifySlack, type Engine, MAX_DELIVERY_ATTEMPTS, SlackPostFailed, type SlackPost, type SlackStatus } from "./Engine.ts";
import type { ClaimedInbound, Links } from "./Links.ts";
import { clip } from "./Prompt.ts";
import { redactSecrets } from "./Redact.ts";

const MAX_SKEW_SECONDS = 300;
const MAX_BODY = 256 * 1024;
export const SLACK_PROFILE = "slack";

export const verifySlackSignature = (secret: Redacted.Redacted<string>, headers: Headers, body: string, nowMs: number): boolean => {
  const timestamp = headers.get("x-slack-request-timestamp") ?? "";
  const signature = headers.get("x-slack-signature") ?? "";
  if (!/^\d{1,12}$/.test(timestamp) || !/^v0=[a-f0-9]{64}$/.test(signature)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  const expected = `v0=${createHmac("sha256", Redacted.value(secret)).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
};

const string = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

export interface SlackMessage {
  readonly kind: "mention" | "direct" | "reply";
  readonly team: string;
  readonly user: string;
  readonly channel: string;
  readonly ts: string;
  /** The thread's root: Board's conversation is always threaded under it. */
  readonly root: string;
  readonly text: string;
}

/** The owner message an event carries, or null for anything to ignore (bots, edits, other people, other teams). */
export const ownerMessage = (config: Pick<SlackConfig, "teamIds" | "ownerUserIds">, payload: Record<string, unknown>): SlackMessage | null => {
  const team = string(payload["team_id"]);
  const event = record(payload["event"]);
  if (team === null || event === null || !config.teamIds.has(team)) return null;
  const type = event["type"];
  if (event["bot_id"] !== undefined || event["subtype"] !== undefined) return null;
  const user = string(event["user"]);
  const channel = string(event["channel"]);
  const ts = string(event["ts"]);
  if (user === null || channel === null || ts === null || !config.ownerUserIds.has(user)) return null;
  // Slack's own team/user IDs on the event must agree with the envelope when present.
  const userTeam = string(event["user_team"]) ?? string(event["team"]);
  if (userTeam !== null && userTeam !== team) return null;
  const threadTs = string(event["thread_ts"]);
  const text = (string(event["text"]) ?? "").replace(/<@[UW][A-Z0-9]+>/g, " ").replace(/\s+/g, " ").trim();
  const root = threadTs ?? ts;
  if (type === "app_mention") return { kind: "mention", team, user, channel, ts, root, text };
  if (type !== "message") return null;
  if (event["channel_type"] === "im") return { kind: threadTs !== null && threadTs !== ts ? "reply" : "direct", team, user, channel, ts, root, text };
  if (threadTs !== null && threadTs !== ts) return { kind: "reply", team, user, channel, ts, root, text };
  return null;
};

export const repositoryIn = (text: string): string | null => /(?:^|\s)repo[=:]\s*([\w.-]+\/[\w.-]+)/i.exec(text)?.[1] ?? null;

const retryAfter = (response: Response): number | undefined => {
  const value = Number(response.headers.get("retry-after") ?? "");
  return Number.isFinite(value) && value > 0 ? Math.min(value, 3600) : undefined;
};

export const slackPoster = (botToken: Redacted.Redacted<string>, fetcher: typeof fetch = fetch): SlackPost => (thread, text) =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetcher("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: { authorization: `Bearer ${Redacted.value(botToken)}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ channel: thread.channel, thread_ts: thread.thread, text, unfurl_links: false, unfurl_media: false }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await response.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (response.status === 429 || body?.error === "ratelimited" || body?.error === "rate_limited") {
        const wait = retryAfter(response);
        throw new SlackPostFailed({ code: "rate_limited", ...(wait === undefined ? {} : { retryAfter: wait }) });
      }
      if (!response.ok || body?.ok !== true) throw new SlackPostFailed({ code: clip(body?.error ?? `http_${response.status}`, 64).replace(/[^\w.-]/g, "_") });
    },
    catch: (error) => error instanceof SlackPostFailed ? error : new SlackPostFailed({ code: "unreachable" }),
  });

/** The pinned status message in a feature's Slack thread: posted once, then edited in place with `chat.update`. */
export const slackStatusPoster = (botToken: Redacted.Redacted<string>, fetcher: typeof fetch = fetch): SlackStatus => {
  const call = (method: "chat.postMessage" | "chat.update", body: Record<string, unknown>) => Effect.tryPromise({
    try: async () => {
      const response = await fetcher(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { authorization: `Bearer ${Redacted.value(botToken)}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ ...body, unfurl_links: false, unfurl_media: false }),
        signal: AbortSignal.timeout(15_000),
      });
      const json = await response.json().catch(() => null) as { ok?: boolean; error?: string; ts?: string } | null;
      if (response.status === 429 || json?.error === "ratelimited" || json?.error === "rate_limited") {
        const wait = retryAfter(response);
        throw new SlackPostFailed({ code: "rate_limited", ...(wait === undefined ? {} : { retryAfter: wait }) });
      }
      if (!response.ok || json?.ok !== true) throw new SlackPostFailed({ code: clip(json?.error ?? `http_${response.status}`, 64).replace(/[^\w.-]/g, "_") });
      return json.ts ?? "";
    },
    catch: (error) => error instanceof SlackPostFailed ? error : new SlackPostFailed({ code: "unreachable" }),
  });
  return {
    post: (thread, text) => call("chat.postMessage", { channel: thread.channel, thread_ts: thread.thread, text }),
    update: (thread, ts, text) => call("chat.update", { channel: thread.channel, ts, text }).pipe(Effect.asVoid),
  };
};

export interface SlackDeps {
  readonly config: SlackConfig;
  readonly ownerActor: string;
  readonly intakeChannel: string;
  readonly defaultRepository: string | null;
  readonly board: Board;
  readonly links: Links;
  readonly engine: Engine;
  readonly post: SlackPost;
  readonly now: () => number;
  readonly wake: () => void;
}

const START_REPLY = (repository: string | null) => repository === null
  ? "Board picked this up but needs a repository before it can start. Reply here with repo=owner/name, or say cancel. Your request is kept as written."
  : `Board picked this up for ${repository} and will post progress and questions in this thread. Reply here to answer; say \`status\` for progress or \`cancel\` to stop.`;

/** Decide one persisted message's outcome. Board-side effects are idempotent by the message's own id. */
const decide = (deps: SlackDeps, item: ClaimedInbound) => Effect.gen(function* () {
  const thread = item.slack;
  const author = deps.board.as(SLACK_PROFILE);
  const link = yield* deps.links.bySlackThread(thread);
  if (link !== null) {
    if (item.ts === thread.thread) return { outcome: "duplicate", reply: null } satisfies Outcome; // The intake message itself.
    if (item.text === "") return { outcome: "status", reply: "Board received an empty message; say `status` for progress or `cancel` to stop." } satisfies Outcome;
    // Mirrored for the record; the bridge's copy is never itself treated as owner words on Board.
    yield* Effect.tryPromise(() => author.reply(link.taskId, { id: item.id, text: clip(`Owner, from Slack: ${item.text}`, 9000), noSync: true })).pipe(
      Effect.catchCause((cause) => Effect.logWarning("slack mirror to Board failed", cause)),
    );
    return yield* deps.engine.converse(link.taskId, item.id, item.text);
  }
  const pending = yield* deps.links.intakeBySlackThread(thread);
  if (pending !== null) {
    if (item.ts === thread.thread) return { outcome: "duplicate", reply: null } satisfies Outcome;
    return yield* deps.engine.converse(pending.taskId, item.id, item.text);
  }
  // A reply in a thread Board did not start is not addressed to Board, unless it mentions Board (kind "mention").
  if (item.kind === "reply") return { outcome: "unknown_request", reply: null } satisfies Outcome;
  if (item.text === "") return { outcome: "needs_repository", reply: "Tell Board what you'd like built, and add repo=owner/name for the repository." } satisfies Outcome;
  const repository = repositoryIn(item.text) ?? repositoryNamed(item.text) ?? deps.defaultRepository;
  const created = yield* Effect.tryPromise(() => author.tasks.create(deps.intakeChannel, {
    id: `slack:${thread.team}:${thread.channel}:${thread.thread}`,
    text: clip(item.text, 9000),
    labels: { source: "slack", ...(repository === null ? {} : { repo: repository }) },
    noSync: true,
  }));
  yield* deps.links.recordIntake({ taskId: created.task.id, owner: deps.ownerActor, request: item.text, repository, slack: thread });
  deps.wake();
  return { outcome: repository === null ? "needs_repository" : "repository_selected", reply: START_REPLY(repository) } satisfies Outcome;
});

const backoff = (attempts: number) => Math.min(1800, 5 * 2 ** Math.min(attempts, 8));

/** One claimed row: decide (once) and deliver its reply (bounded), recording every failure. */
const processInbound = (deps: SlackDeps, item: ClaimedInbound) => Effect.gen(function* () {
  let reply = item.replyText;
  if (item.status === "received") {
    const decided = yield* decide(deps, item).pipe(
      Effect.map((outcome) => ({ ok: true as const, outcome })),
      Effect.catchCause((cause) => Effect.logWarning(`slack message ${item.id} failed`, cause).pipe(Effect.as({ ok: false as const }))),
    );
    if (!decided.ok) {
      const final = item.attempts + 1 >= MAX_DELIVERY_ATTEMPTS;
      yield* deps.links.retryInbound(item.id, item.claimToken, "handler_failed", backoff(item.attempts + 1), final,
        final ? "Board could not process this message after several attempts. Nothing was changed; please send it again." : null);
      if (!final) return;
      reply = "Board could not process this message after several attempts. Nothing was changed; please send it again.";
    } else {
      yield* deps.links.handledInbound(item.id, item.claimToken, decided.outcome.outcome, decided.outcome.reply);
      reply = decided.outcome.reply;
    }
  }
  if (reply === null) return yield* deps.links.releaseInbound(item.id, item.claimToken);
  const sent = yield* deps.post(item.slack, clip(redactSecrets(reply), 3500)).pipe(
    Effect.as(null),
    Effect.catchTag("SlackPostFailed", (failure) => Effect.succeed(classifySlack(failure))),
  );
  if (sent === null) return yield* deps.links.repliedInbound(item.id, item.claimToken);
  const attempts = item.status === "received" ? 1 : item.attempts + 1;
  yield* deps.links.retryInbound(item.id, item.claimToken, sent.code, Math.max(sent.retryAfter ?? 0, backoff(attempts)), sent.permanent || attempts >= MAX_DELIVERY_ATTEMPTS);
});

/** The drain the engine runs at the start of each pass. Rows are leased, so concurrent workers never share one. */
export const slackInbox = (deps: SlackDeps) => (workerId: string) => Effect.gen(function* () {
  const claimed = yield* deps.links.claimInbound(workerId, 20, 120);
  for (const item of claimed) {
    yield* processInbound(deps, item).pipe(Effect.catchCause((cause) => Effect.logWarning(`slack inbox ${item.id}`, cause)));
  }
  return claimed.length;
});

/** The Slack Events API route (`/api/board/webhooks/slack`, the path the Tunnel ingress forwards). Answers 2xx only once the event's effects are durable. */
export const handleSlack = (deps: SlackDeps, request: Request) => Effect.gen(function* () {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY) return new Response(null, { status: 413 });
  const body = yield* Effect.promise(() => request.text());
  if (body.length > MAX_BODY) return new Response(null, { status: 413 });
  if (!verifySlackSignature(deps.config.signingSecret, request.headers, body, deps.now())) return new Response(null, { status: 401 });
  let payload: Record<string, unknown> | null;
  try { payload = record(JSON.parse(body)); } catch { payload = null; }
  if (payload === null) return new Response(null, { status: 400 });
  if (payload["type"] === "url_verification" && typeof payload["challenge"] === "string") {
    return Response.json({ challenge: payload["challenge"] });
  }
  if (payload["type"] !== "event_callback") return new Response(null, { status: 204 });
  const message = ownerMessage(deps.config, payload);
  if (message === null) return new Response(null, { status: 204 });
  // Persist before acknowledging; everything else happens in the drain, so a slow Board or Sortie never loses it.
  return yield* deps.links.recordInbound({
    id: `slack:${message.team}:${message.channel}:${message.ts}`, source: "slack",
    slack: { team: message.team, channel: message.channel, thread: message.root }, ts: message.ts, kind: message.kind, text: message.text,
  }).pipe(
    Effect.tap((fresh) => Effect.sync(() => { if (fresh) deps.wake(); })),
    Effect.as(new Response(null, { status: 204 })),
    Effect.catchCause((cause) => Effect.logWarning("slack event not recorded", cause).pipe(Effect.as(new Response(null, { status: 500 })))),
  );
});
