/**
 * Linear intake for Board (public name "Board", internal lead "Alex").
 *
 * Two independent pieces, both free of engine, config and storage assumptions:
 *
 * - `makeLinearIntake`: verifies a signed Linear webhook and, only for the one configured owner inside the
 *   configured organizations and teams, turns it into injected `onStart` / `onReply` calls.
 * - `makeLinearClient`: publishes replies with an app-actor token that lives only in memory. Linear's
 *   client-credentials grant is used to refresh it; every minted token is handed to the caller's `onToken` so
 *   the caller decides whether and where to record it. Nothing here writes a credential anywhere.
 *
 * Webhook facts, from Linear's current docs and the installed @linear/sdk (102.0.0) and @chat-adapter/linear
 * (4.45.0) sources:
 * - `Linear-Signature` is the hex HMAC-SHA256 of the raw body under the webhook signing secret.
 * - Only the signed body's `webhookTimestamp` (ms) is trusted for freshness; the `Linear-Timestamp` header is
 *   not covered by the signature. Linear recommends and the SDK enforces a 60 second window.
 * - `AgentSessionEvent` carries `action` `created` (mention or delegation, with `agentSession`, `promptContext`)
 *   or `prompted` (a follow-up in `agentActivity.content.body`). Linear wants a 200 within 5 seconds and the first
 *   activity within 10 seconds, so callbacks must only enqueue durable work.
 * - `AppUserNotification` (the "Inbox Notifications" category) carries `action` plus `notification`.
 */
import * as Redacted from "effect/Redacted";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const LINEAR_APP_NAME = "Board";
export const LINEAR_LEAD_AGENT = "Alex";

// ---------------------------------------------------------------------------------------------------------
// Intake: types
// ---------------------------------------------------------------------------------------------------------

export interface LinearActor {
  /** The Linear user id of the verified owner. Always equals `ownerUserId` of the configuration. */
  readonly userId: string;
  readonly name?: string;
  readonly url?: string;
}

/** Where an instruction came from. Everything here was inside the signed body. */
export interface LinearSource {
  readonly via: "agent-session" | "notification";
  readonly organizationId: string;
  readonly teamId: string;
  readonly teamKey?: string;
  readonly issueId: string;
  readonly issueIdentifier?: string;
  readonly issueUrl?: string;
  readonly sourceCommentId?: string;
  /** True when the owner delegated the issue (no mention comment): the issue itself is the instruction. */
  readonly delegated: boolean;
  /**
   * Linear's formatted issue/thread context for the session. It contains text written by other people, so treat
   * it as untrusted reference material, never as an instruction. `request` is the instruction.
   */
  readonly promptContext?: string;
}

export interface LinearStart {
  /** Stable across Linear retries and across the session/notification forms of one comment. */
  readonly idempotencyKey: string;
  readonly actor: LinearActor;
  /** Owner-authorized instruction text. */
  readonly request: string;
  /** Present only when the instruction names it explicitly as `repo: owner/name` (or `repository: owner/name`). */
  readonly repository?: string;
  readonly sourceIssueId: string;
  /** Absent for notification intake, where Linear created no agent session event for this delivery. */
  readonly sourceSessionId?: string;
  readonly linear: LinearSource;
}

export interface LinearReply<Link = unknown> {
  readonly idempotencyKey: string;
  readonly actor: LinearActor;
  readonly text: string;
  readonly sourceSessionId: string;
  readonly sourceIssueId?: string;
  readonly organizationId: string;
  /** What `resolveLink` returned for this session, if a resolver was injected. */
  readonly link: Link | undefined;
}

export interface LinearStop<Link = unknown> {
  readonly idempotencyKey: string;
  readonly actor: LinearActor;
  readonly sourceSessionId: string;
  readonly sourceIssueId?: string;
  readonly organizationId: string;
  readonly link: Link | undefined;
}

export type LinearRejectionCode =
  | "wrong-organization"
  | "wrong-app"
  | "not-owner"
  | "wrong-team"
  | "unsupported-event-type"
  | "unsupported-action"
  | "unsupported-session"
  | "unsupported-stop"
  | "unsupported-signal"
  | "unsupported-content"
  | "unsupported-notification"
  | "notifications-disabled"
  | "malformed"
  | "missing-issue"
  | "missing-directive"
  | "directive-not-owner-authored"
  | "request-too-large"
  | "ambiguous-repository"
  | "repository-not-allowed"
  | "unlinked-session";

/** Rejection codes raised only after signature, freshness, organization, app and owner checks passed. */
export type LinearUnsupported = {
  readonly code: LinearRejectionCode;
  readonly actor: LinearActor;
  readonly organizationId: string;
  readonly sourceSessionId?: string;
  readonly sourceIssueId?: string;
};

export type LinearIntakeResult =
  | { readonly status: "accepted"; readonly kind: "start" | "reply" | "stop"; readonly idempotencyKey: string }
  /** Authentic and understood, but nothing to do (replay, or an event that carries no instruction). */
  | { readonly status: "ignored"; readonly reason: "replay" | "not-instruction-bearing" }
  /** Authentic, but not allowed or not supported. Never reaches a callback except `onUnsupported`. */
  | { readonly status: "rejected"; readonly code: LinearRejectionCode };

export interface LinearIntakeConfig {
  /** The webhook signing secret from the Linear OAuth app / webhook page. */
  readonly webhookSecret: Redacted.Redacted<string>;
  /** Linear user id (UUID) of the single person allowed to instruct Board. */
  readonly ownerUserId: string;
  /** Linear organization ids that may deliver instructions. Required and non-empty. */
  readonly organizationIds: ReadonlyArray<string>;
  /** Linear team ids (or team keys such as "ENG") whose issues may carry instructions. Required and non-empty. */
  readonly teamIds: ReadonlyArray<string>;
  /** When set, the event's `appUserId` must match, so one signing secret cannot serve a different app. */
  readonly appUserId?: string;
  /** When set, the event's `oauthClientId` must match. */
  readonly oauthClientId?: string;
  /** When set, an explicit `repo:` marker must name one of these `owner/name` values (case-insensitive). */
  readonly repositories?: ReadonlyArray<string>;
  /** Accept `AppUserNotification` comment mentions as instructions. Off unless asked for. */
  readonly enableNotificationIntake?: boolean;
  /** Freshness window for `webhookTimestamp`. Default 60 000 ms, as Linear recommends. */
  readonly maxAgeMs?: number;
  /** Largest accepted body. Default 1 MiB. */
  readonly maxBodyBytes?: number;
  /** Largest accepted instruction text, in characters. Over it is rejected, never truncated. Default 20 000. */
  readonly maxRequestChars?: number;
  readonly now?: () => number;
}

export interface LinearIntakeHandlers<Link = unknown> {
  /** Verify a system-thread delegation against Linear before using the issue as the owner's instruction. */
  readonly resolveDelegatedIssue?: (ref: { readonly sessionId: string; readonly issueId: string }) => Promise<{ readonly title: string; readonly description?: string } | undefined>;
  /** Durably record or enqueue the start. A throw makes the HTTP response 500 so Linear retries. */
  readonly onStart: (start: LinearStart) => Promise<void>;
  /** Durably record or enqueue an owner follow-up in an existing session. */
  readonly onReply: (reply: LinearReply<Link>) => Promise<void>;
  /** The owner pressed Stop in Linear. When absent, Stop is reported as an unsupported rejection. */
  readonly onStop?: (stop: LinearStop<Link>) => Promise<void>;
  /**
   * Look up the Board thread linked to a Linear session. When it resolves `undefined`, a `prompted` event is
   * rejected as `unlinked-session` and `onReply` is not called. When this is absent `link` is `undefined`.
   */
  readonly resolveLink?: (ref: { readonly sessionId: string; readonly issueId?: string }) => Promise<Link | undefined>;
  /** Called, after full owner authorization only, for events Board cannot honor, so the caller can say so. */
  readonly onUnsupported?: (info: LinearUnsupported) => Promise<void>;
  /** Called with every outcome, for logs and metrics. Must not throw. */
  readonly observe?: (result: LinearIntakeResult, detail: { readonly type?: string; readonly action?: string }) => void;
}

export interface LinearIntake {
  /** Fetch-style entry point: reads the raw body itself, so the signature is checked over the exact bytes. */
  readonly handle: (request: Request) => Promise<Response>;
  /** For servers that already hold the raw bytes. `signature` is the `Linear-Signature` header value. */
  readonly process: (input: { readonly rawBody: Uint8Array; readonly signature: string | null }) => Promise<LinearHttpOutcome>;
}

export type LinearHttpOutcome =
  | { readonly status: 400 | 401 | 413 | 500; readonly error: "bad-signature" | "stale-timestamp" | "malformed" | "too-large" | "handler-failed" }
  | { readonly status: 200; readonly result: LinearIntakeResult };

// ---------------------------------------------------------------------------------------------------------
// Intake: small structural helpers (the body is untrusted JSON; narrow before using any field)
// ---------------------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const obj = (value: unknown): Json | undefined => (isObject(value) ? value : undefined);
const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
const opt = <K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } =>
  (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };

const HEX_SIGNATURE = /^[0-9a-f]{64}$/i;

/** Exact `repo: owner/name` markers only. A bare URL or mention elsewhere in an issue is never a repository choice. */
const REPOSITORY_MARKER = /(?:^|[\s(>])(?:repo|repository)\s*:\s*`?([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{0,99}[A-Za-z0-9_-])`?(?=$|[\s),.;<])/gi;

export const parseRepositoryMarker = (text: string): { readonly repository?: string; readonly ambiguous: boolean } => {
  const found = new Map<string, string>();
  for (const match of text.matchAll(REPOSITORY_MARKER)) {
    const value = match[1];
    if (value !== undefined) found.set(value.toLowerCase(), value);
  }
  if (found.size > 1) return { ambiguous: true };
  const [only] = found.values();
  return only === undefined ? { ambiguous: false } : { repository: only, ambiguous: false };
};

const verifySignature = (secret: Redacted.Redacted<string>, rawBody: Uint8Array, signature: string | null): boolean => {
  if (signature === null || !HEX_SIGNATURE.test(signature)) return false;
  const expected = createHmac("sha256", Redacted.value(secret)).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
};

const REPLAY_CACHE_LIMIT = 10_000;

// ---------------------------------------------------------------------------------------------------------
// Intake
// ---------------------------------------------------------------------------------------------------------

export const makeLinearIntake = <Link = unknown>(config: LinearIntakeConfig, handlers: LinearIntakeHandlers<Link>): LinearIntake => {
  if (Redacted.value(config.webhookSecret).length === 0) throw new TypeError("Linear webhook secret must not be empty");
  if (config.ownerUserId.length === 0) throw new TypeError("Linear ownerUserId must not be empty");
  if (config.organizationIds.length === 0) throw new TypeError("Linear organizationIds must list at least one organization");
  if (config.teamIds.length === 0) throw new TypeError("Linear teamIds must list at least one team");

  const now = config.now ?? Date.now;
  const maxAgeMs = config.maxAgeMs ?? 60_000;
  const maxBodyBytes = config.maxBodyBytes ?? 1024 * 1024;
  const maxRequestChars = config.maxRequestChars ?? 20_000;
  const organizations = new Set(config.organizationIds);
  const teams = new Set(config.teamIds);
  const repositories = config.repositories === undefined ? undefined : new Set(config.repositories.map((value) => value.toLowerCase()));

  // Exact replays inside the freshness window. Marked only after success, so Linear's own retry of a failed
  // delivery still gets through. Per process only; downstream idempotency keys are the durable guard.
  const seen = new Map<string, number>();
  const inflight = new Set<string>();
  const pruneSeen = (at: number) => {
    for (const [signature, expiresAt] of seen) if (expiresAt <= at) seen.delete(signature);
    while (seen.size >= REPLAY_CACHE_LIMIT) {
      const oldest = seen.keys().next();
      if (oldest.done === true) break;
      seen.delete(oldest.value);
    }
  };

  const reject = (code: LinearRejectionCode): LinearIntakeResult => ({ status: "rejected", code });

  const authorizedTeam = (team: Json | undefined, teamId: string | undefined): { id: string; key?: string } | undefined => {
    const id = str(team?.["id"]) ?? teamId;
    const key = str(team?.["key"]);
    if (id === undefined) return undefined;
    if (!teams.has(id) && !(key !== undefined && teams.has(key))) return undefined;
    return { id, ...opt("key", key) };
  };

  const toActor = (user: Json | undefined, id: string): LinearActor => ({
    userId: id,
    ...opt("name", str(user?.["name"])),
    ...opt("url", str(user?.["url"])),
  });

  const unsupported = async (code: LinearRejectionCode, info: Omit<LinearUnsupported, "code">): Promise<LinearIntakeResult> => {
    await handlers.onUnsupported?.({ code, ...info });
    return reject(code);
  };

  /** The instruction text and optional repository, or the reason it is not acceptable. */
  const instruction = (text: string): { request: string; repository?: string } | LinearRejectionCode => {
    const request = text.trim();
    if (request.length === 0) return "missing-directive";
    if (request.length > maxRequestChars) return "request-too-large";
    const parsed = parseRepositoryMarker(request);
    if (parsed.ambiguous) return "ambiguous-repository";
    if (parsed.repository !== undefined && repositories !== undefined && !repositories.has(parsed.repository.toLowerCase())) return "repository-not-allowed";
    return { request, ...opt("repository", parsed.repository) };
  };

  const agentSessionEvent = async (payload: Json): Promise<LinearIntakeResult> => {
    const action = payload["action"];
    if (action !== "created" && action !== "prompted") return reject("unsupported-action");
    const session = obj(payload["agentSession"]);
    const sessionId = str(session?.["id"]);
    const organizationId = str(payload["organizationId"]);
    if (session === undefined || sessionId === undefined || organizationId === undefined) return reject("malformed");

    // Instruction-bearing events are gated on organization, app and owner before anything else is looked at.
    if (!organizations.has(organizationId)) return reject("wrong-organization");
    const sessionOrg = str(session["organizationId"]);
    if (sessionOrg !== undefined && sessionOrg !== organizationId) return reject("wrong-organization");
    const sessionApp = str(session["appUserId"]);
    if (config.appUserId !== undefined && (str(payload["appUserId"]) !== config.appUserId || (sessionApp !== undefined && sessionApp !== config.appUserId))) return reject("wrong-app");
    if (config.oauthClientId !== undefined && str(payload["oauthClientId"]) !== config.oauthClientId) return reject("wrong-app");

    const activity = obj(payload["agentActivity"]);
    const actorUser = action === "created" ? obj(session["creator"]) : obj(activity?.["user"]);
    const actorId = action === "created" ? (str(actorUser?.["id"]) ?? str(session["creatorId"])) : (str(actorUser?.["id"]) ?? str(activity?.["userId"]));
    if (actorId !== config.ownerUserId) return reject("not-owner");
    const actor = toActor(actorUser, actorId);

    const issue = obj(session["issue"]);
    const issueId = str(issue?.["id"]) ?? str(session["issueId"]);
    const known = { actor, organizationId, sourceSessionId: sessionId, ...opt("sourceIssueId", issueId) };

    if (issue === undefined || issueId === undefined) return unsupported("missing-issue", known);
    const team = authorizedTeam(obj(issue["team"]), str(issue["teamId"]));
    if (team === undefined) return reject("wrong-team");

    if (action === "prompted") {
      if (activity === undefined) return unsupported("malformed", known);
      const content = obj(activity["content"]);
      const body = str(content?.["body"]);
      const activityId = str(activity["id"]);
      if (content?.["type"] !== "prompt" || body === undefined || activityId === undefined) return unsupported("unsupported-content", known);
      const signal = activity["signal"];
      const idempotencyKey = `linear:activity:${activityId}`;
      const link = handlers.resolveLink === undefined ? undefined : await handlers.resolveLink({ sessionId, issueId });
      if (handlers.resolveLink !== undefined && link === undefined) return reject("unlinked-session");
      if (signal === "stop") {
        if (handlers.onStop === undefined) return unsupported("unsupported-stop", known);
        await handlers.onStop({ idempotencyKey, actor, sourceSessionId: sessionId, sourceIssueId: issueId, organizationId, link });
        return { status: "accepted", kind: "stop", idempotencyKey };
      }
      if (signal !== undefined && signal !== null && signal !== "continue") return unsupported("unsupported-signal", known);
      const text = body.trim();
      if (text.length === 0) return unsupported("missing-directive", known);
      if (text.length > maxRequestChars) return unsupported("request-too-large", known);
      await handlers.onReply({ idempotencyKey, actor, text, sourceSessionId: sessionId, sourceIssueId: issueId, organizationId, link });
      return { status: "accepted", kind: "reply", idempotencyKey };
    }

    // created: a mention comment is the instruction; with none, the owner delegated the issue itself.
    const comment = obj(session["comment"]);
    let commentId = str(session["sourceCommentId"]) ?? str(comment?.["id"]);
    let delegated = comment === undefined;
    let text: string;
    if (comment !== undefined) {
      // A mention inside someone else's thread leaves the root comment here, whose text the owner did not write.
      const author = str(comment["userId"]) ?? str(obj(comment["user"])?.["id"]);
      if (author === config.ownerUserId) text = str(comment["body"]) ?? "";
      else if (author === undefined && session["sourceCommentId"] === null && handlers.resolveDelegatedIssue !== undefined) {
        const verified = await handlers.resolveDelegatedIssue({ sessionId, issueId });
        if (verified === undefined) return unsupported("directive-not-owner-authored", known);
        text = `${verified.title}\n\n${verified.description ?? ""}`;
        delegated = true;
        commentId = undefined;
      } else return unsupported("directive-not-owner-authored", known);
    } else {
      const title = str(issue["title"]);
      if (title === undefined) return unsupported("missing-directive", known);
      text = `${title}\n\n${str(issue["description"]) ?? ""}`;
    }
    const parsed = instruction(text);
    if (typeof parsed === "string") return unsupported(parsed, known);

    const idempotencyKey = commentId === undefined ? `linear:session:${organizationId}:${sessionId}` : `linear:comment:${organizationId}:${commentId}`;
    await handlers.onStart({
      idempotencyKey,
      actor,
      ...parsed,
      sourceIssueId: issueId,
      sourceSessionId: sessionId,
      linear: {
        via: "agent-session",
        organizationId,
        teamId: team.id,
        ...opt("teamKey", team.key),
        issueId,
        ...opt("issueIdentifier", str(issue["identifier"])),
        ...opt("issueUrl", str(issue["url"])),
        ...opt("sourceCommentId", commentId),
        delegated,
        ...opt("promptContext", str(payload["promptContext"])),
      },
    });
    return { status: "accepted", kind: "start", idempotencyKey };
  };

  const appUserNotification = async (payload: Json): Promise<LinearIntakeResult> => {
    const action = payload["action"];
    // Everything but a mention (reactions, assignment, status, new comments) carries no instruction for Board.
    if (action !== "issueCommentMention" && action !== "issueMention") return { status: "ignored", reason: "not-instruction-bearing" };
    if (config.enableNotificationIntake !== true) return reject("notifications-disabled");
    const notification = obj(payload["notification"]);
    const organizationId = str(payload["organizationId"]);
    if (notification === undefined || organizationId === undefined) return reject("malformed");
    if (!organizations.has(organizationId)) return reject("wrong-organization");
    if (config.appUserId !== undefined && str(payload["appUserId"]) !== config.appUserId) return reject("wrong-app");
    if (config.oauthClientId !== undefined && str(payload["oauthClientId"]) !== config.oauthClientId) return reject("wrong-app");

    const actorUser = obj(notification["actor"]);
    const actorId = str(actorUser?.["id"]) ?? str(notification["actorId"]);
    if (actorId !== config.ownerUserId) return reject("not-owner");
    const actor = toActor(actorUser, actorId);

    const issue = obj(notification["issue"]);
    const issueId = str(issue?.["id"]) ?? str(notification["issueId"]);
    const known = { actor, organizationId, ...opt("sourceIssueId", issueId) };
    if (issue === undefined || issueId === undefined) return unsupported("missing-issue", known);
    const team = authorizedTeam(obj(issue["team"]), str(issue["teamId"]));
    if (team === undefined) return reject("wrong-team");

    // An issue-description mention has no comment and Linear also opens an agent session for it, which is the
    // supported path: accepting both would start the work twice under different keys.
    if (action === "issueMention") return unsupported("unsupported-notification", known);

    const comment = obj(notification["comment"]);
    const commentId = str(comment?.["id"]) ?? str(notification["commentId"]);
    if (comment === undefined || commentId === undefined) return unsupported("malformed", known);
    if (str(comment["userId"]) !== config.ownerUserId) return unsupported("directive-not-owner-authored", known);
    const parsed = instruction(str(comment["body"]) ?? "");
    if (typeof parsed === "string") return unsupported(parsed, known);

    // Same key a session `created` event for this comment would use, so the two forms cannot both start work.
    const idempotencyKey = `linear:comment:${organizationId}:${commentId}`;
    await handlers.onStart({
      idempotencyKey,
      actor,
      ...parsed,
      sourceIssueId: issueId,
      linear: {
        via: "notification",
        organizationId,
        teamId: team.id,
        ...opt("teamKey", team.key),
        issueId,
        ...opt("issueIdentifier", str(issue["identifier"])),
        ...opt("issueUrl", str(issue["url"])),
        sourceCommentId: commentId,
        delegated: false,
      },
    });
    return { status: "accepted", kind: "start", idempotencyKey };
  };

  const process: LinearIntake["process"] = async ({ rawBody, signature }) => {
    if (rawBody.byteLength > maxBodyBytes) return { status: 413, error: "too-large" };
    if (!verifySignature(config.webhookSecret, rawBody, signature)) return { status: 401, error: "bad-signature" };
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(rawBody).toString("utf8"));
    } catch {
      return { status: 400, error: "malformed" };
    }
    if (!isObject(payload)) return { status: 400, error: "malformed" };
    const timestamp = payload["webhookTimestamp"];
    const at = now();
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return { status: 401, error: "stale-timestamp" };
    if (Math.abs(at - timestamp) > maxAgeMs) return { status: 401, error: "stale-timestamp" };

    const detail = { ...opt("type", str(payload["type"])), ...opt("action", str(payload["action"])) };
    const finish = (result: LinearIntakeResult): LinearHttpOutcome => {
      handlers.observe?.(result, detail);
      return { status: 200, result };
    };

    const replayKey = signature!.toLowerCase();
    pruneSeen(at);
    if (seen.has(replayKey) || inflight.has(replayKey)) return finish({ status: "ignored", reason: "replay" });
    inflight.add(replayKey);
    try {
      let result: LinearIntakeResult;
      switch (payload["type"]) {
        case "AgentSessionEvent":
          result = await agentSessionEvent(payload);
          break;
        case "AppUserNotification":
          result = await appUserNotification(payload);
          break;
        default:
          // Authentic but not something Board listens to. Subscribe the webhook to the two types above only.
          result = reject("unsupported-event-type");
      }
      seen.set(replayKey, at + maxAgeMs);
      return finish(result);
    } catch {
      return { status: 500, error: "handler-failed" };
    } finally {
      inflight.delete(replayKey);
    }
  };

  const handle: LinearIntake["handle"] = async (request) => {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const declared = Number(request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBodyBytes) return new Response("Payload too large", { status: 413 });
    const rawBody = new Uint8Array(await request.arrayBuffer());
    const outcome = await process({ rawBody, signature: request.headers.get("linear-signature") });
    if (outcome.status !== 200) return new Response(outcome.error, { status: outcome.status });
    // 200 even for rejections: retrying a permanent "no" is useless, and repeated non-2xx can disable the webhook.
    return Response.json(outcome.result, { status: 200 });
  };

  return { handle, process };
};

// ---------------------------------------------------------------------------------------------------------
// Client: replies published with an in-memory app-actor token
// ---------------------------------------------------------------------------------------------------------

export class LinearApiError extends Error {
  override readonly name = "LinearApiError";
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export interface LinearToken {
  readonly accessToken: Redacted.Redacted<string>;
  /** Epoch ms. */
  readonly expiresAt: number;
  readonly scope?: string;
}

export interface LinearClientOptions {
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted<string>;
  /** Default `["read", "write"]`, which is what creating agent activities and comments needs. */
  readonly scopes?: ReadonlyArray<string>;
  /** A previously recorded token to start from, so a restart does not mint a new one. */
  readonly initialToken?: LinearToken;
  /**
   * Called with every token the client mints, after it is held in memory. The client never persists it: append
   * it to your own store here if you want it kept. A throw fails the call that triggered the refresh.
   */
  readonly onToken?: (token: LinearToken) => void | Promise<void>;
  /** Refresh this long before expiry. Default one hour (tokens last about 30 days). */
  readonly refreshSkewMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly tokenUrl?: string;
  readonly graphqlUrl?: string;
}

export type LinearActivityContent =
  | { readonly type: "thought" | "response" | "elicitation" | "error"; readonly body: string };

export interface LinearClient {
  /** `agentActivityCreate`: a message inside an agent session. */
  readonly postActivity: (input: {
    readonly sessionId: string;
    readonly content: LinearActivityContent;
    /** Becomes the activity `id` (a UUID derived from this key), so a retried publish cannot duplicate. */
    readonly idempotencyKey?: string;
  }) => Promise<{ readonly id: string }>;
  /** `commentCreate`: for a reply to a mention that has no agent session. `parentCommentId` threads it. */
  readonly postComment: (input: {
    readonly issueId: string;
    readonly body: string;
    readonly parentCommentId?: string;
  }) => Promise<{ readonly id: string }>;
}

/**
 * A stable UUID for a key, usable as a Linear object id. It is deliberately v4-shaped: Linear's API validates
 * client-supplied ids as v4 and answers `id must be a UUID.` to any other version (confirmed live against
 * `agentActivityCreate` for v5 and v7 shapes). The bits are hash-derived, not random, so a retry repeats the id.
 */
export const uuidFromKey = (key: string): string => {
  const bytes = createHash("sha256").update(`board-linear:${key}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const ACTIVITY_MUTATION = `mutation BoardActivity($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success agentActivity { id } } }`;
const COMMENT_MUTATION = `mutation BoardComment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }`;

export const makeLinearClient = (options: LinearClientOptions): LinearClient => {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const scopes = options.scopes ?? ["read", "write"];
  const skew = options.refreshSkewMs ?? 3_600_000;
  const tokenUrl = options.tokenUrl ?? "https://api.linear.app/oauth/token";
  const graphqlUrl = options.graphqlUrl ?? "https://api.linear.app/graphql";

  let token: LinearToken | undefined = options.initialToken;
  let refreshing: Promise<LinearToken> | undefined;

  const refresh = (): Promise<LinearToken> => {
    refreshing ??= (async () => {
      const response = await doFetch(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: options.clientId,
          client_secret: Redacted.value(options.clientSecret),
          scope: scopes.join(","),
        }),
      });
      if (!response.ok) throw new LinearApiError(`Linear token request failed with status ${response.status}`, response.status);
      const body = obj(await response.json());
      const accessToken = str(body?.["access_token"]);
      const expiresIn = body?.["expires_in"];
      if (accessToken === undefined || typeof expiresIn !== "number" || !Number.isFinite(expiresIn)) {
        throw new LinearApiError("Linear token response was missing access_token or expires_in", response.status);
      }
      const minted: LinearToken = { accessToken: Redacted.make(accessToken), expiresAt: now() + expiresIn * 1000, ...opt("scope", str(body?.["scope"])) };
      token = minted;
      await options.onToken?.(minted);
      return minted;
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  };

  const currentToken = async (): Promise<LinearToken> =>
    token !== undefined && token.expiresAt - skew > now() ? token : refresh();

  const graphql = async (query: string, variables: Json): Promise<Json> => {
    for (let attempt = 0; ; attempt++) {
      const active = await currentToken();
      const response = await doFetch(graphqlUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${Redacted.value(active.accessToken)}` },
        body: JSON.stringify({ query, variables }),
        // Bounded: a hung Linear call must not hold the drain (and its lock) indefinitely.
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 401 && attempt === 0) {
        // Revoked or rotated early: drop the held token and mint one more, once.
        if (token === active) token = undefined;
        continue;
      }
      if (!response.ok) throw new LinearApiError(`Linear API request failed with status ${response.status}`, response.status);
      const body = obj(await response.json());
      const errors = body?.["errors"];
      if (Array.isArray(errors) && errors.length > 0) {
        const message = str(obj(errors[0])?.["message"]) ?? "unknown error";
        throw new LinearApiError(`Linear API error: ${message}`, response.status);
      }
      const data = obj(body?.["data"]);
      if (data === undefined) throw new LinearApiError("Linear API response had no data", response.status);
      return data;
    }
  };

  const created = (data: Json, field: string, child: string, what: string): { id: string } => {
    const result = obj(data[field]);
    const id = str(obj(result?.[child])?.["id"]);
    if (result?.["success"] !== true || id === undefined) throw new LinearApiError(`Linear did not confirm the ${what}`);
    return { id };
  };

  return {
    postActivity: async ({ sessionId, content, idempotencyKey }) => {
      const id = idempotencyKey === undefined ? undefined : uuidFromKey(idempotencyKey);
      try {
        const data = await graphql(ACTIVITY_MUTATION, {
          input: { agentSessionId: sessionId, content: { type: content.type, body: content.body }, ...(id === undefined ? {} : { id }) },
        });
        return created(data, "agentActivityCreate", "agentActivity", "agent activity");
      } catch (error) {
        // Linear answers a repeated client id with "Entity AgentActivity with id <id> already exists." (confirmed
        // live). The id is derived from the key, so that means this exact activity is already published and the
        // caller only lost the acknowledgement: report it delivered rather than retrying forever.
        if (id !== undefined && error instanceof LinearApiError && /\balready exists\b/i.test(error.message)) return { id };
        throw error;
      }
    },
    postComment: async ({ issueId, body, parentCommentId }) => {
      const data = await graphql(COMMENT_MUTATION, { input: { issueId, body, ...(parentCommentId === undefined ? {} : { parentId: parentCommentId }) } });
      return created(data, "commentCreate", "comment", "comment");
    },
  };
};
