/** Durable Linear-to-Board mappings and owner replies. Webhooks only persist; publishing runs in the worker. */
import type { Board } from "@vercel/board";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { Pool } from "pg";
import type { BoardConfig } from "./Config.ts";
import { BRIDGE_PROFILE, type Engine } from "./Engine.ts";
import { answerOf, ownerHold, statusOf } from "@sortie/coordinator";
import { LinearApiError, makeLinearClient, makeLinearIntake, type LinearClient, type LinearIntakeResult, type LinearToken } from "./Linear.ts";
import type { Links } from "./Links.ts";
import { clip } from "./Prompt.ts";
import { redactSecrets } from "./Redact.ts";
import type { Store } from "./Store.ts";

export interface LinearBridgeConfig {
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted<string>;
  readonly webhookSecret: Redacted.Redacted<string>;
  readonly ownerId: string;
  readonly appUserId: string;
  readonly organizationIds: readonly string[];
  readonly teamIds: readonly string[];
  readonly token: LinearToken;
}

export const readLinearBridgeConfig = (env: Readonly<Record<string, string | undefined>>): LinearBridgeConfig | null => {
  if (!env["BOARD_LINEAR_CLIENT_ID"]) return null;
  const get = (key: string) => {
    const value = env[`BOARD_LINEAR_${key}`]?.trim();
    if (!value) throw new Error(`Missing BOARD_LINEAR_${key}`);
    return value;
  };
  const ownerId = get("OWNER_USER_IDS");
  if (ownerId.includes(",")) throw new Error("Exactly one BOARD_LINEAR_OWNER_USER_IDS is required");
  const expiresAt = Number(get("TOKEN_EXPIRES_AT")) * 1000;
  if (!Number.isFinite(expiresAt)) throw new Error("Invalid BOARD_LINEAR_TOKEN_EXPIRES_AT");
  return {
    clientId: get("CLIENT_ID"), clientSecret: Redacted.make(get("CLIENT_SECRET")),
    webhookSecret: Redacted.make(get("WEBHOOK_SECRET")), ownerId, appUserId: get("APP_USER_ID"),
    organizationIds: get("ORGANIZATION_IDS").split(","), teamIds: get("TEAM_IDS").split(","),
    token: { accessToken: Redacted.make(get("ACCESS_TOKEN")), expiresAt },
  };
};

/** Labels in the webhook body are attacker-controlled strings; only short identifiers are ever logged. */
const label = (value: string | undefined) => value !== undefined && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(value) ? value : "other";
const PRE_AUTH_CODES = new Set(["bad-signature", "stale-timestamp", "malformed", "too-large", "handler-failed"]);

/** One log line per webhook outcome: kind or code only, never the payload, text, ids, headers or secrets. */
export const intakeLogLine = (result: LinearIntakeResult, detail: { readonly type?: string; readonly action?: string }): string => {
  const what = result.status === "accepted" ? `kind=${result.kind}` : result.status === "rejected" ? `code=${result.code}` : `reason=${result.reason}`;
  return `linear webhook ${result.status} ${what} type=${label(detail.type)} action=${label(detail.action)}`;
};

/** Failures raised before the event is understood (signature, freshness, size, handler) carry a fixed code in the body. */
export const rejectedResponseLogLine = (status: number, body: string): string =>
  `linear webhook rejected http=${status} code=${PRE_AUTH_CODES.has(body) ? body : "other"}`;

interface SessionLink { session_id: string; task_id: string; issue_id: string; last_version: string; }
interface SessionRow extends SessionLink { failures: number; failing_version: string | null; failed_version: string | null; retry_at: Date; }
interface ReplyRow { id: string; session_id: string; task_id: string; text: string; cancel: boolean; outcome: string | null; reply_text: string | null; attempts: number; }
interface StartRow { id: string; session_id: string; issue_id: string; request: string; repository: string | null; attempts: number; }

/** Bounded: after this many attempts a Linear publication or reply is a recorded, counted failure. */
export const MAX_LINEAR_ATTEMPTS = 8;

/**
 * A fixed code and whether retrying can help. Never the error's message, which may echo payloads. Rejections Linear
 * will repeat (auth, missing session, invalid input) are permanent; rate limits, timeouts and 5xx are transient.
 */
export const classifyLinear = (error: unknown): { readonly permanent: boolean; readonly code: string } => {
  if (error instanceof LinearApiError) {
    const status = error.status;
    if (/rate.?limit/i.test(error.message)) return { permanent: false, code: "linear_rate_limited" };
    if (status === 408 || status === 429 || (status !== undefined && status >= 500)) return { permanent: false, code: `linear_http_${status}` };
    if (status !== undefined && status >= 400) return { permanent: true, code: `linear_http_${status}` };
    if (/not found|could not find|does not exist|archived|not authori[sz]ed|forbidden|invalid/i.test(error.message)) return { permanent: true, code: "linear_rejected" };
    return { permanent: false, code: "linear_unconfirmed" };
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return { permanent: false, code: "linear_timeout" };
  if (error instanceof Error && error.message === "Linear credential renewal required") return { permanent: false, code: "linear_credentials" };
  const tag = error !== null && typeof error === "object" && "_tag" in error && typeof error._tag === "string" && /^\w{1,64}$/.test(error._tag) ? error._tag
    : error instanceof Error && /^\w{1,64}$/.test(error.name) ? error.name : "unknown";
  return { permanent: false, code: tag };
};

export const makeLinearBridge = async (deps: {
  config: LinearBridgeConfig; boardConfig: BoardConfig; pool: Pool; board: Board;
  links: Links; store: Store; engine: Engine; wake: () => void; client?: LinearClient;
}) => {
  const { config, boardConfig, pool, links, store, engine } = deps;
  const author = deps.board.as("linear");
  const bridge = deps.board.as(BRIDGE_PROFILE);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sortie_board.linear_sessions (
      session_id text PRIMARY KEY, task_id text NOT NULL, issue_id text NOT NULL,
      last_version bigint NOT NULL DEFAULT -2, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sortie_board.linear_replies (
      id text PRIMARY KEY, session_id text NOT NULL, text text NOT NULL, cancel boolean NOT NULL,
      completed boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
    );
    -- Each row is retried on its own schedule and records its outcome; one failure never stalls the others.
    ALTER TABLE sortie_board.linear_replies ADD COLUMN IF NOT EXISTS outcome text;
    ALTER TABLE sortie_board.linear_replies ADD COLUMN IF NOT EXISTS reply_text text;
    ALTER TABLE sortie_board.linear_replies ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
    ALTER TABLE sortie_board.linear_replies ADD COLUMN IF NOT EXISTS last_error text;
    ALTER TABLE sortie_board.linear_replies ADD COLUMN IF NOT EXISTS available_at timestamptz NOT NULL DEFAULT now();
    -- 'failed' once the answer could not be published (bounded or permanent): counted, never retried silently.
    ALTER TABLE sortie_board.linear_replies ADD COLUMN IF NOT EXISTS reply_status text;
    ALTER TABLE sortie_board.linear_sessions ADD COLUMN IF NOT EXISTS failures integer NOT NULL DEFAULT 0;
    ALTER TABLE sortie_board.linear_sessions ADD COLUMN IF NOT EXISTS retry_at timestamptz NOT NULL DEFAULT now();
    ALTER TABLE sortie_board.linear_sessions ADD COLUMN IF NOT EXISTS last_error text;
    -- The state version the failure count applies to, and the last version that failed for good. A newer version
    -- always gets its own bounded attempts; a failed one is counted until a newer version is published.
    ALTER TABLE sortie_board.linear_sessions ADD COLUMN IF NOT EXISTS failing_version bigint;
    ALTER TABLE sortie_board.linear_sessions ADD COLUMN IF NOT EXISTS failed_version bigint;
    -- Verified Linear starts, persisted before the webhook answers; the Board request is created by the drain.
    CREATE TABLE IF NOT EXISTS sortie_board.linear_starts (
      id text PRIMARY KEY, session_id text NOT NULL UNIQUE, issue_id text NOT NULL, request text NOT NULL, repository text,
      status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'started', 'failed')),
      task_id text, attempts integer NOT NULL DEFAULT 0, last_error text,
      available_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  const client = deps.client ?? makeLinearClient({
    clientId: config.clientId, clientSecret: config.clientSecret,
    scopes: ["read", "write", "app:assignable", "app:mentionable"], initialToken: config.token,
    // Persistent replacement credentials must be captured on the operator's machine in .env.prod.
    // Refuse to mint on OCI; renewal uses the protected provisioning procedure.
    fetch: Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(input).includes("/oauth/token")) return Promise.reject(new Error("Linear credential renewal required"));
      return fetch(input, init);
    }, { preconnect: fetch.preconnect }),
  });
  const intake = makeLinearIntake<SessionLink>({
    webhookSecret: config.webhookSecret, ownerUserId: config.ownerId,
    organizationIds: config.organizationIds, teamIds: config.teamIds,
    appUserId: config.appUserId, oauthClientId: config.clientId,
    maxRequestChars: 9000,
  }, {
    resolveDelegatedIssue: async ({ sessionId, issueId }) => {
      const response = await fetch("https://api.linear.app/graphql", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${Redacted.value(config.token.accessToken)}` },
        body: JSON.stringify({ query: "query($id: String!) { agentSession(id: $id) { creator { id } appUser { id } sourceComment { id } comment { user { id } } issue { id title description delegate { id } } } }", variables: { id: sessionId } }),
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) throw new Error("Linear delegation verification unavailable");
      const result = await response.json() as { data?: { agentSession?: { creator?: { id: string }; appUser?: { id: string }; sourceComment?: unknown; comment?: { user?: unknown }; issue?: { id: string; title: string; description: string | null; delegate?: { id: string } } } }; errors?: unknown };
      if (result.errors) throw new Error("Linear delegation verification unavailable");
      const session = result.data?.agentSession;
      const issue = session?.issue;
      if (!session || session.creator?.id !== config.ownerId || session.appUser?.id !== config.appUserId
        || session.sourceComment !== null || session.comment?.user !== null || issue?.id !== issueId
        || issue.delegate?.id !== config.appUserId || typeof issue.title !== "string") return undefined;
      return { title: issue.title, description: issue.description ?? "" };
    },
    observe: (result, detail) => {
      try { Effect.runSync(result.status === "rejected" ? Effect.logWarning(intakeLogLine(result, detail)) : Effect.logInfo(intakeLogLine(result, detail))); } catch { /* Logging never changes the response. */ }
    },
    // Only persists the verified start: the Board request is created by the drain, never inside Linear's webhook budget.
    onStart: async (start) => {
      if (!start.sourceSessionId) throw new Error("Linear agent session required");
      await pool.query(`INSERT INTO sortie_board.linear_starts (id, session_id, issue_id, request, repository)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [start.idempotencyKey, start.sourceSessionId, start.sourceIssueId, start.request, start.repository ?? null]);
      deps.wake();
    },
    // A session whose start is recorded but not yet drained is known: its replies wait for the drain, in order.
    resolveLink: async ({ sessionId }) => (await pool.query<SessionLink>(
      `SELECT session_id, task_id, issue_id, last_version::text FROM sortie_board.linear_sessions WHERE session_id=$1
       UNION ALL SELECT session_id, coalesce(task_id, ''), issue_id, '-2' FROM sortie_board.linear_starts WHERE session_id=$1 LIMIT 1`, [sessionId])).rows[0],
    onReply: async (reply) => {
      await pool.query(`INSERT INTO sortie_board.linear_replies (id, session_id, text, cancel)
        VALUES ($1,$2,$3,false) ON CONFLICT DO NOTHING`, [reply.idempotencyKey, reply.sourceSessionId, reply.text]);
      deps.wake();
    },
    onStop: async (stop) => {
      await pool.query(`INSERT INTO sortie_board.linear_replies (id, session_id, text, cancel)
        VALUES ($1,$2,'',true) ON CONFLICT DO NOTHING`, [stop.idempotencyKey, stop.sourceSessionId]);
      deps.wake();
    },
  });
  const backoffSeconds = (attempts: number) => Math.min(1800, 5 * 2 ** Math.min(attempts, 8));
  const FINISHED_OUTCOMES = new Set(["canceled", "already_finished", "finished_clarified", "pending_canceled"]);

  /** Best effort: a Linear failure is also stated in the Board thread (idempotent id), so it is visible to the owner. */
  const reportOnBoard = async (taskId: string, id: string, text: string) => {
    if (taskId === "") return;
    await bridge.reply(taskId, { id, text }).catch(() => undefined);
  };

  /** A verified start: create the Board request (idempotent by the Linear key), record it as trusted intake, link the session. */
  const handleStart = async (start: StartRow) => {
    try {
      const created = await author.tasks.create(boardConfig.intakeChannel, {
        id: start.id, text: start.request,
        labels: { source: "linear", ...(start.repository === null ? {} : { repo: start.repository }) }, noSync: true,
      });
      await Effect.runPromise(links.recordIntake({ taskId: created.task.id, owner: boardConfig.ownerActor,
        request: start.request, repository: start.repository, slack: null }));
      await pool.query(`INSERT INTO sortie_board.linear_sessions (session_id, task_id, issue_id)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [start.session_id, created.task.id, start.issue_id]);
      await pool.query("UPDATE sortie_board.linear_starts SET status='started', task_id=$2, last_error=NULL WHERE id=$1", [start.id, created.task.id]);
      deps.wake();
    } catch (error) {
      const failure = classifyLinear(error);
      const attempts = start.attempts + 1;
      const final = attempts >= MAX_LINEAR_ATTEMPTS;
      await pool.query(`UPDATE sortie_board.linear_starts SET attempts=$2, last_error=$3, available_at=now() + $4 * interval '1 second',
        status = CASE WHEN $5 THEN 'failed' ELSE status END WHERE id=$1`,
        [start.id, attempts, failure.code, backoffSeconds(attempts), final]).catch(() => undefined);
      if (final) {
        // Replies to a request that was never recorded have nothing to act on; the error activity below answers them.
        await pool.query(`UPDATE sortie_board.linear_replies SET completed=true, outcome=coalesce(outcome, 'start_failed'), last_error='start_failed'
          WHERE session_id=$1 AND NOT completed`, [start.session_id]).catch(() => undefined);
        // Recorded and counted; the owner is told in the session rather than left without an answer.
        await client.postActivity({ sessionId: start.session_id,
          content: { type: "error", body: "Board could not record this request after several attempts. Nothing was started; please send it again." },
          idempotencyKey: `board:start-failed:${start.id}` }).catch(() => undefined);
      }
    }
  };

  /** One owner reply or stop: decide once through the shared conversation core, then answer in the session (bounded). */
  const handleReply = async (reply: ReplyRow) => {
    let decided = reply.outcome !== null;
    try {
      let outcome = reply.outcome;
      let text = reply.reply_text;
      if (outcome === null) {
        const result = await Effect.runPromise(engine.converse(reply.task_id, reply.id, reply.cancel ? "cancel" : reply.text));
        outcome = result.outcome;
        text = result.reply;
        await pool.query("UPDATE sortie_board.linear_replies SET outcome=$2, reply_text=$3, attempts=0 WHERE id=$1", [reply.id, outcome, text]);
        decided = true;
        deps.wake();
      }
      if (text !== null && text !== "") {
        await client.postActivity({ sessionId: reply.session_id,
          content: { type: outcome === "needs_repository" ? "elicitation" : FINISHED_OUTCOMES.has(outcome) ? "response" : "thought", body: clip(redactSecrets(text), 8000) },
          idempotencyKey: `board:reply:${reply.id}` });
      }
      await pool.query("UPDATE sortie_board.linear_replies SET completed=true, reply_status='delivered', last_error=NULL WHERE id=$1", [reply.id]);
    } catch (error) {
      const failure = classifyLinear(error);
      const attempts = (decided && reply.outcome === null ? 0 : reply.attempts) + 1;
      const final = (decided && failure.permanent) || attempts >= MAX_LINEAR_ATTEMPTS;
      // A final failure is a recorded outcome (visible in the row and the failed-delivery count), never a silent drop.
      await pool.query(`UPDATE sortie_board.linear_replies SET attempts=$2, last_error=$3, available_at=now() + $4 * interval '1 second',
        completed = $5, outcome = CASE WHEN $5 THEN coalesce(outcome, 'failed') ELSE outcome END,
        reply_status = CASE WHEN $5 THEN 'failed' ELSE reply_status END WHERE id=$1`,
        [reply.id, attempts, failure.code, backoffSeconds(attempts), final]).catch(() => undefined);
      if (final && !decided) {
        await client.postActivity({ sessionId: reply.session_id,
          content: { type: "error", body: "Board could not process this message after several attempts. Nothing was changed; please send it again." },
          idempotencyKey: `board:reply-failed:${reply.id}` }).catch(() => undefined);
      }
      if (final) await reportOnBoard(reply.task_id, `linear-reply-failed:${reply.id}`, `Board could not answer an owner message in Linear (${failure.code}). Execution is not affected.`);
    }
  };

  /** Before a feature exists the request is either waiting for a repository or about to start: two distinct versions. */
  const PENDING_VERSION = -1;
  const NEEDS_REPOSITORY_VERSION = -3;
  const CLOSED_VERSION = -4;
  const pendingVersion = async (taskId: string) => {
    const state = (await author.thread(taskId, { limit: 1 }).catch(() => null))?.message.task?.state;
    return state === "blocked" ? NEEDS_REPOSITORY_VERSION : state === "canceled" || state === "completed" ? CLOSED_VERSION : PENDING_VERSION;
  };

  const describe = async (version: number, state: Awaited<ReturnType<typeof loadState>>) => {
    if (state !== null) {
      const question = ownerHold(state);
      const headline = statusOf(state, new Map(), Date.now()).headline;
      return question !== null ? `Board needs your answer: ${question.hold?.question?.question ?? question.hold?.reason ?? "See the Board thread."}`
        : headline === "sortie_failed" ? `Sortie failed (a platform problem, not a question for you): ${state.blocker ?? "see the Board thread."}`
        : headline === "retrying" || headline === "waiting_for_capacity" ? "Board hit a runtime problem and is retrying automatically. Nothing is needed from you."
        : headline === "re_evaluating" ? "Board is re-evaluating a result that had no typed outcome. Nothing is needed from you yet."
        : state.status === "reviewed_pr" ? `Reviewed PR ready: ${state.candidate?.pullRequestUrl ?? "See Board"}${state.candidate === null ? "" : ` at ${state.candidate.headSha}`}. Nothing has been merged or deployed.`
        : state.status === "answered" ? clip(answerOf(state) ?? "Board answered. See the Board thread.", 8000)
        : state.status === "canceled" ? "Board canceled this feature. Existing work is preserved."
        : `Board is working on ${state.stage.replaceAll("_", " ")}.`;
    }
    return version === NEEDS_REPOSITORY_VERSION
      ? "Board needs a repository before it can start. Reply with repo=owner/name, or stop the session to cancel."
      : version === CLOSED_VERSION ? "This request was closed before work started. Nothing is running."
      : "Board received your request and has not started it yet.";
  };
  const loadState = async (taskId: string) => {
    const link = await Effect.runPromise(links.byTask(taskId));
    return link === null ? null : await Effect.runPromise(store.loadFeature(link.featureId));
  };

  /**
   * Publish a session's current state once per version. Each version gets at most `MAX_LINEAR_ATTEMPTS` attempts
   * (fewer when Linear's rejection is permanent), then is recorded failed and reported on Board; a newer version is
   * always tried again on its own. Sessions are isolated: one failing session never delays another.
   */
  const publish = async (session: SessionRow, now: number) => {
    let version = -1;
    try {
      const state = await loadState(session.task_id);
      version = state?.version ?? await pendingVersion(session.task_id);
      if (Number(session.last_version) === version) return;
      if (session.failed_version !== null && Number(session.failed_version) === version) return;
      if (session.failing_version !== null && Number(session.failing_version) === version && session.retry_at.getTime() > now) return;
      const body = redactSecrets(await describe(version, state));
      const blocked = state?.status === "blocked" || version === NEEDS_REPOSITORY_VERSION;
      await client.postActivity({ sessionId: session.session_id,
        content: { type: blocked ? "elicitation" : version === CLOSED_VERSION ? "response" : state === null || state.status === "active" ? "thought" : "response", body },
        idempotencyKey: `board:${session.session_id}:${version}` });
      await pool.query(`UPDATE sortie_board.linear_sessions SET last_version=$2, failures=0, failing_version=NULL, last_error=NULL
        WHERE session_id=$1`, [session.session_id, version]);
    } catch (error) {
      const failure = classifyLinear(error);
      const failures = (session.failing_version !== null && Number(session.failing_version) === version ? Number(session.failures) : 0) + 1;
      const final = failure.permanent || failures >= MAX_LINEAR_ATTEMPTS;
      await pool.query(`UPDATE sortie_board.linear_sessions SET failures=$2, failing_version=$3, last_error=$4,
          retry_at=now() + $5 * interval '1 second', failed_version = CASE WHEN $6 THEN $3 ELSE failed_version END
        WHERE session_id=$1`, [session.session_id, failures, version, failure.code, backoffSeconds(failures), final]).catch(() => undefined);
      if (final) await reportOnBoard(session.task_id, `linear-failed:${session.session_id}:${version}`, `Board could not publish its latest status to Linear (${failure.code}). Execution is not affected; the next status change is tried again.`);
    }
  };

  const pass = async () => {
    const starts = await pool.query<StartRow>(`SELECT id, session_id, issue_id, request, repository, attempts FROM sortie_board.linear_starts
      WHERE status='received' AND available_at <= now() ORDER BY created_at LIMIT 50`);
    for (const start of starts.rows) await handleStart(start);
    const replies = await pool.query<ReplyRow>(`
      SELECT r.*, s.task_id FROM sortie_board.linear_replies r JOIN sortie_board.linear_sessions s USING(session_id)
      WHERE NOT r.completed AND r.available_at <= now() ORDER BY r.created_at LIMIT 100`);
    for (const reply of replies.rows) await handleReply(reply);
    // Keyset pagination keeps older conversations from hiding newer ones.
    let after = "";
    for (;;) {
      const now = Date.now();
      const page = await pool.query<SessionRow>("SELECT * FROM sortie_board.linear_sessions WHERE session_id>$1 ORDER BY session_id LIMIT 100", [after]);
      for (const session of page.rows) await publish(session, now);
      if (page.rows.length < 100) return;
      after = page.rows[page.rows.length - 1]!.session_id;
    }
  };
  const handle: typeof intake.handle = async (request) => {
    const response = await intake.handle(request);
    if (response.status !== 200) {
      try {
        const line = rejectedResponseLogLine(response.status, await response.clone().text());
        Effect.runSync(Effect.logWarning(line));
      } catch { /* Logging never changes the response. */ }
    }
    return response;
  };
  return { handle, pass };
};
