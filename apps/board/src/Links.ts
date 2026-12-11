/**
 * The bridge's own durable records, beside the coordinator's: which Board task a feature lives in, trusted
 * non-Board intake, observed candidate branches, and delivered Slack notes. Schema `sortie_board`.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export class LinksError extends Schema.TaggedError<LinksError>()("LinksError", {
  operation: Schema.String,
  /** SQLSTATE only, never a message: messages may echo row values. */
  code: Schema.String,
}) {}

export class LinkConflict extends Schema.TaggedError<LinkConflict>()("LinkConflict", {
  reason: Schema.Literals(["task_linked_elsewhere", "feature_linked_elsewhere"]),
}) {}

export interface SlackThread {
  readonly team: string;
  readonly channel: string;
  readonly thread: string;
}

export interface FeatureLink {
  readonly featureId: string;
  readonly taskId: string;
  readonly slack: SlackThread | null;
  /** The coordinator generation whose block this bridge last mirrored onto the Board task. */
  readonly blockedGeneration: number | null;
  /** The last thread message that existed when the block was mirrored; only owner replies after it resume work. */
  readonly blockedAfter: string | null;
  /** The last Board thread message already handled as owner input; null until first observed. */
  readonly boardCursor: string | null;
}

export interface TrustedIntake {
  readonly taskId: string;
  readonly owner: string;
  readonly request: string;
  readonly repository: string | null;
  readonly slack: SlackThread | null;
}

const ddl = `
CREATE SCHEMA IF NOT EXISTS sortie_board;
CREATE TABLE IF NOT EXISTS sortie_board.features (
  feature_id text PRIMARY KEY,
  task_id text NOT NULL UNIQUE,
  slack_team text,
  slack_channel text,
  slack_thread text,
  blocked_generation bigint,
  blocked_after text,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS features_slack_thread ON sortie_board.features(slack_team, slack_channel, slack_thread)
  WHERE slack_thread IS NOT NULL;
CREATE TABLE IF NOT EXISTS sortie_board.intake (
  task_id text PRIMARY KEY,
  owner text NOT NULL,
  request text NOT NULL,
  repository text,
  slack_team text NOT NULL,
  slack_channel text NOT NULL,
  slack_thread text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (slack_team, slack_channel, slack_thread)
);
CREATE TABLE IF NOT EXISTS sortie_board.candidates (
  feature_id text NOT NULL,
  head_sha text NOT NULL,
  branch text NOT NULL,
  session_id text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (feature_id, head_sha)
);
ALTER TABLE sortie_board.intake ALTER COLUMN slack_team DROP NOT NULL;
ALTER TABLE sortie_board.intake ALTER COLUMN slack_channel DROP NOT NULL;
ALTER TABLE sortie_board.intake ALTER COLUMN slack_thread DROP NOT NULL;
CREATE TABLE IF NOT EXISTS sortie_board.slack_deliveries (
  effect_id text PRIMARY KEY,
  delivered_at timestamptz NOT NULL DEFAULT now()
);
-- Per-channel notification delivery: execution never waits on it, and a failure is a visible record, not a loop.
CREATE TABLE IF NOT EXISTS sortie_board.deliveries (
  effect_id text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('board', 'slack')),
  status text NOT NULL CHECK (status IN ('attempting', 'pending', 'delivered', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (effect_id, channel)
);
-- Verified inbound owner messages, persisted before the webhook is acknowledged, with their reply obligation.
CREATE TABLE IF NOT EXISTS sortie_board.inbox (
  id text PRIMARY KEY,
  source text NOT NULL,
  slack_team text NOT NULL,
  slack_channel text NOT NULL,
  slack_thread text NOT NULL,
  message_ts text NOT NULL,
  kind text NOT NULL,
  text text NOT NULL,
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'handled', 'failed')),
  outcome text,
  reply_text text,
  reply_status text NOT NULL DEFAULT 'none' CHECK (reply_status IN ('none', 'pending', 'delivered', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  available_at timestamptz NOT NULL DEFAULT now(),
  claim_token text,
  locked_until timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  sequence bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX IF NOT EXISTS inbox_open ON sortie_board.inbox(available_at)
  WHERE status = 'received' OR reply_status = 'pending';
-- What Board last observed of each dispatch's session. Only new session events count as progress.
CREATE TABLE IF NOT EXISTS sortie_board.observations (
  dispatch_id text PRIMARY KEY,
  session_status text NOT NULL,
  last_event_seq bigint NOT NULL,
  progressed_at timestamptz NOT NULL,
  observed_at timestamptz NOT NULL
);
ALTER TABLE sortie_board.features ADD COLUMN IF NOT EXISTS board_cursor text;
ALTER TABLE sortie_board.intake ADD COLUMN IF NOT EXISTS canceled_at timestamptz;
-- Requests held before a feature exists (no repository yet): owner replies on Board after the cursor are answered.
CREATE TABLE IF NOT EXISTS sortie_board.pending_tasks (
  task_id text PRIMARY KEY,
  board_cursor text NOT NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- One decided outcome per Board owner message (or batch), recorded before its reply, so a retry re-sends the same reply.
CREATE TABLE IF NOT EXISTS sortie_board.board_messages (
  id text PRIMARY KEY,
  task_id text NOT NULL,
  phase text NOT NULL CHECK (phase IN ('pending', 'feature')),
  outcome text NOT NULL,
  reply_text text,
  handled_at timestamptz NOT NULL DEFAULT now()
);
-- Runtime liveness beside progress: the runner's heartbeat, a fixed active-command label, the turn's models.
ALTER TABLE sortie_board.observations ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;
ALTER TABLE sortie_board.observations ADD COLUMN IF NOT EXISTS activity_label text;
ALTER TABLE sortie_board.observations ADD COLUMN IF NOT EXISTS activity_started_at timestamptz;
ALTER TABLE sortie_board.observations ADD COLUMN IF NOT EXISTS models jsonb;
-- One pinned status message per feature and channel, edited in place; the hash skips identical updates.
CREATE TABLE IF NOT EXISTS sortie_board.status_messages (
  feature_id text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('board', 'slack')),
  message_ref text,
  last_hash text,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (feature_id, channel)
);
`;

export type DeliveryChannel = "board" | "slack";

export interface Delivery {
  readonly status: "attempting" | "pending" | "delivered" | "failed";
  readonly attempts: number;
  readonly lastError: string | null;
}

export interface InboundMessage {
  readonly id: string;
  readonly source: "slack";
  readonly slack: SlackThread;
  readonly ts: string;
  readonly kind: string;
  readonly text: string;
}

export interface ClaimedInbound extends InboundMessage {
  readonly status: "received" | "handled" | "failed";
  readonly replyText: string | null;
  readonly attempts: number;
  readonly claimToken: string;
}

export interface Observation {
  readonly sessionStatus: string;
  readonly lastEventSeq: number;
  readonly progressedAt: Date;
  readonly observedAt: Date;
  readonly heartbeatAt: Date | null;
  readonly activity: { readonly label: string; readonly startedAt: Date } | null;
  readonly models: { readonly requested: string | null; readonly reported: string | null; readonly executed: readonly string[] } | null;
}

/** What the runtime reported besides status and sequence (absent from older runtimes). */
export interface Liveness {
  readonly heartbeatAt: Date | null;
  readonly activity: { readonly label: string; readonly startedAt: Date } | null;
  readonly models: Observation["models"];
}

interface ObservationRow {
  session_status: string; last_event_seq: string; progressed_at: Date; observed_at: Date;
  heartbeat_at: Date | null; activity_label: string | null; activity_started_at: Date | null; models: Observation["models"] | null;
}
const toObservation = (row: ObservationRow): Observation => ({
  sessionStatus: row.session_status, lastEventSeq: Number(row.last_event_seq), progressedAt: row.progressed_at, observedAt: row.observed_at,
  heartbeatAt: row.heartbeat_at ?? null,
  activity: row.activity_label !== null && row.activity_label !== undefined && row.activity_started_at ? { label: row.activity_label, startedAt: row.activity_started_at } : null,
  models: row.models ?? null,
});

const io = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, LinksError | LinkConflict> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => {
      if (cause instanceof LinkConflict) return cause;
      const raw = typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : "unknown";
      return new LinksError({ operation, code: /^[A-Z0-9]{5}$/.test(raw) ? raw : "unknown" });
    },
  });

interface LinkRow {
  feature_id: string;
  task_id: string;
  slack_team: string | null;
  slack_channel: string | null;
  slack_thread: string | null;
  blocked_generation: string | null;
  blocked_after: string | null;
  board_cursor: string | null;
}

const toLink = (row: LinkRow): FeatureLink => ({
  featureId: row.feature_id,
  taskId: row.task_id,
  slack: row.slack_team !== null && row.slack_channel !== null && row.slack_thread !== null
    ? { team: row.slack_team, channel: row.slack_channel, thread: row.slack_thread }
    : null,
  blockedGeneration: row.blocked_generation === null ? null : Number(row.blocked_generation),
  blockedAfter: row.blocked_after,
  boardCursor: row.board_cursor ?? null,
});

export const makeLinks = (pool: Pool) => ({
  initialize: io("initialize", async () => { await pool.query(ddl); }),

  /** Idempotent; refuses to point a task or a feature at a second partner. */
  link: (featureId: string, taskId: string, slack: SlackThread | null) => io("link", async (): Promise<FeatureLink> => {
    await pool.query(
      `INSERT INTO sortie_board.features (feature_id, task_id, slack_team, slack_channel, slack_thread)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [featureId, taskId, slack?.team ?? null, slack?.channel ?? null, slack?.thread ?? null],
    );
    const { rows } = await pool.query<LinkRow>("SELECT * FROM sortie_board.features WHERE feature_id = $1 OR task_id = $2", [featureId, taskId]);
    const row = rows.find((candidate) => candidate.feature_id === featureId);
    if (row === undefined) throw new LinkConflict({ reason: "task_linked_elsewhere" });
    if (row.task_id !== taskId) throw new LinkConflict({ reason: "feature_linked_elsewhere" });
    return toLink(row);
  }),

  byFeature: (featureId: string) => io("byFeature", async (): Promise<FeatureLink | null> => {
    const { rows } = await pool.query<LinkRow>("SELECT * FROM sortie_board.features WHERE feature_id = $1", [featureId]);
    return rows[0] === undefined ? null : toLink(rows[0]);
  }),

  byTask: (taskId: string) => io("byTask", async (): Promise<FeatureLink | null> => {
    const { rows } = await pool.query<LinkRow>("SELECT * FROM sortie_board.features WHERE task_id = $1", [taskId]);
    return rows[0] === undefined ? null : toLink(rows[0]);
  }),

  bySlackThread: (thread: SlackThread) => io("bySlackThread", async (): Promise<FeatureLink | null> => {
    const { rows } = await pool.query<LinkRow>(
      "SELECT * FROM sortie_board.features WHERE slack_team = $1 AND slack_channel = $2 AND slack_thread = $3",
      [thread.team, thread.channel, thread.thread],
    );
    return rows[0] === undefined ? null : toLink(rows[0]);
  }),

  markBlocked: (featureId: string, generation: number, lastMessageId: string) => io("markBlocked", async () => {
    await pool.query(
      `UPDATE sortie_board.features SET blocked_generation = $2, blocked_after = $3
       WHERE feature_id = $1 AND (blocked_generation IS NULL OR blocked_generation < $2)`,
      [featureId, generation, lastMessageId],
    );
  }),

  /** True the first time this Slack thread is recorded. */
  recordIntake: (intake: TrustedIntake) => io("recordIntake", async (): Promise<boolean> => {
    const result = await pool.query(
      `INSERT INTO sortie_board.intake (task_id, owner, request, repository, slack_team, slack_channel, slack_thread)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [intake.taskId, intake.owner, intake.request, intake.repository, intake.slack?.team ?? null, intake.slack?.channel ?? null, intake.slack?.thread ?? null],
    );
    return result.rowCount === 1;
  }),

  intake: (taskId: string) => io("intake", async (): Promise<TrustedIntake | null> => {
    const { rows } = await pool.query<{ task_id: string; owner: string; request: string; repository: string | null; slack_team: string | null; slack_channel: string | null; slack_thread: string | null }>(
      "SELECT * FROM sortie_board.intake WHERE task_id = $1", [taskId],
    );
    const row = rows[0];
    return row === undefined ? null : {
      taskId: row.task_id, owner: row.owner, request: row.request, repository: row.repository,
      slack: row.slack_team !== null && row.slack_channel !== null && row.slack_thread !== null
        ? { team: row.slack_team, channel: row.slack_channel, thread: row.slack_thread } : null,
    };
  }),

  recordCandidate: (featureId: string, headSha: string, branch: string, sessionId: string) => io("recordCandidate", async () => {
    await pool.query(
      `INSERT INTO sortie_board.candidates (feature_id, head_sha, branch, session_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT (feature_id, head_sha) DO NOTHING`,
      [featureId, headSha.toLowerCase(), branch, sessionId],
    );
  }),

  candidate: (featureId: string, headSha: string) => io("candidate", async (): Promise<{ branch: string; sessionId: string } | null> => {
    const { rows } = await pool.query<{ branch: string; session_id: string }>(
      "SELECT branch, session_id FROM sortie_board.candidates WHERE feature_id = $1 AND head_sha = $2", [featureId, headSha.toLowerCase()],
    );
    return rows[0] === undefined ? null : { branch: rows[0].branch, sessionId: rows[0].session_id };
  }),

  setBoardCursor: (featureId: string, messageId: string) => io("setBoardCursor", async () => {
    await pool.query("UPDATE sortie_board.features SET board_cursor = $2 WHERE feature_id = $1", [featureId, messageId]);
  }),

  /** Links whose feature row was never inserted (a crash inside `begin`). Bounded page. */
  orphans: io("orphans", async (): Promise<readonly { featureId: string; taskId: string }[]> => {
    const { rows } = await pool.query<{ feature_id: string; task_id: string }>(
      `SELECT l.feature_id, l.task_id FROM sortie_board.features l
       LEFT JOIN sortie_coordinator.features f ON f.id = l.feature_id
       WHERE f.id IS NULL AND l.created_at < now() - interval '30 seconds' ORDER BY l.created_at LIMIT 20`,
    );
    return rows.map((row) => ({ featureId: row.feature_id, taskId: row.task_id }));
  }),

  setIntakeRepository: (taskId: string, repository: string) => io("setIntakeRepository", async () => {
    await pool.query("UPDATE sortie_board.intake SET repository = $2 WHERE task_id = $1", [taskId, repository]);
  }),

  cancelIntake: (taskId: string) => io("cancelIntake", async () => {
    await pool.query("UPDATE sortie_board.intake SET canceled_at = coalesce(canceled_at, now()) WHERE task_id = $1", [taskId]);
  }),

  intakeBySlackThread: (thread: SlackThread) => io("intakeBySlackThread", async (): Promise<{ taskId: string; repository: string | null; canceled: boolean } | null> => {
    const { rows } = await pool.query<{ task_id: string; repository: string | null; canceled_at: Date | null }>(
      "SELECT task_id, repository, canceled_at FROM sortie_board.intake WHERE slack_team = $1 AND slack_channel = $2 AND slack_thread = $3",
      [thread.team, thread.channel, thread.thread],
    );
    const row = rows[0];
    return row === undefined ? null : { taskId: row.task_id, repository: row.repository, canceled: row.canceled_at !== null };
  }),

  // ---- pending intake (no feature yet) ----

  /** True the first time; the cursor is the last thread message when Board started listening (history is never replayed). */
  holdPending: (taskId: string, cursor: string) => io("holdPending", async (): Promise<boolean> => {
    const result = await pool.query(
      "INSERT INTO sortie_board.pending_tasks (task_id, board_cursor) VALUES ($1, $2) ON CONFLICT (task_id) DO NOTHING", [taskId, cursor],
    );
    return result.rowCount === 1;
  }),

  /** Unresolved held requests, oldest first. Bounded page. */
  pendingTasks: (limit = 50) => io("pendingTasks", async (): Promise<readonly { taskId: string; cursor: string }[]> => {
    const { rows } = await pool.query<{ task_id: string; board_cursor: string }>(
      "SELECT task_id, board_cursor FROM sortie_board.pending_tasks WHERE resolved_at IS NULL ORDER BY created_at, task_id LIMIT $1", [limit],
    );
    return rows.map((row) => ({ taskId: row.task_id, cursor: row.board_cursor }));
  }),

  /** Where a held request's Board conversation stopped, also after it was resolved (the feature continues from it). */
  pendingCursor: (taskId: string) => io("pendingCursor", async (): Promise<string | null> => {
    const { rows } = await pool.query<{ board_cursor: string }>("SELECT board_cursor FROM sortie_board.pending_tasks WHERE task_id = $1", [taskId]);
    return rows[0]?.board_cursor ?? null;
  }),

  setPendingCursor: (taskId: string, cursor: string) => io("setPendingCursor", async () => {
    await pool.query("UPDATE sortie_board.pending_tasks SET board_cursor = $2 WHERE task_id = $1", [taskId, cursor]);
  }),

  resolvePending: (taskId: string) => io("resolvePending", async () => {
    await pool.query("UPDATE sortie_board.pending_tasks SET resolved_at = coalesce(resolved_at, now()) WHERE task_id = $1", [taskId]);
  }),

  boardMessage: (id: string) => io("boardMessage", async (): Promise<{ outcome: string; reply: string | null } | null> => {
    const { rows } = await pool.query<{ outcome: string; reply_text: string | null }>("SELECT outcome, reply_text FROM sortie_board.board_messages WHERE id = $1", [id]);
    return rows[0] === undefined ? null : { outcome: rows[0].outcome, reply: rows[0].reply_text };
  }),

  /** First decision wins: a concurrent or repeated record keeps the original outcome and reply. */
  recordBoardMessage: (id: string, taskId: string, phase: "pending" | "feature", outcome: string, reply: string | null) => io("recordBoardMessage", async (): Promise<{ outcome: string; reply: string | null }> => {
    await pool.query(
      `INSERT INTO sortie_board.board_messages (id, task_id, phase, outcome, reply_text) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
      [id, taskId, phase, outcome, reply],
    );
    const { rows } = await pool.query<{ outcome: string; reply_text: string | null }>("SELECT outcome, reply_text FROM sortie_board.board_messages WHERE id = $1", [id]);
    return { outcome: rows[0]!.outcome, reply: rows[0]!.reply_text };
  }),

  // ---- notification delivery ----

  delivery: (effectId: string, channel: DeliveryChannel) => io("delivery", async (): Promise<Delivery | null> => {
    const { rows } = await pool.query<{ status: Delivery["status"]; attempts: number; last_error: string | null }>(
      "SELECT status, attempts, last_error FROM sortie_board.deliveries WHERE effect_id = $1 AND channel = $2", [effectId, channel],
    );
    if (rows[0] !== undefined) return { status: rows[0].status, attempts: rows[0].attempts, lastError: rows[0].last_error };
    // Deliveries recorded before per-channel records existed.
    if (channel === "slack") {
      const legacy = await pool.query("SELECT 1 FROM sortie_board.slack_deliveries WHERE effect_id = $1", [effectId]);
      if ((legacy.rowCount ?? 0) > 0) return { status: "delivered", attempts: 1, lastError: null };
    }
    return null;
  }),

  /** Recorded before the external call, so a crash after the provider accepted it is detectable as `attempting`. */
  beginDelivery: (effectId: string, channel: DeliveryChannel) => io("beginDelivery", async (): Promise<number> => {
    const { rows } = await pool.query<{ attempts: number }>(
      `INSERT INTO sortie_board.deliveries (effect_id, channel, status, attempts) VALUES ($1, $2, 'attempting', 1)
       ON CONFLICT (effect_id, channel) DO UPDATE SET status = 'attempting', attempts = sortie_board.deliveries.attempts + 1, updated_at = now()
       WHERE sortie_board.deliveries.status NOT IN ('delivered', 'failed') RETURNING attempts`, [effectId, channel],
    );
    return rows[0]?.attempts ?? 0;
  }),

  endDelivery: (effectId: string, channel: DeliveryChannel, status: "pending" | "delivered" | "failed", code: string | null = null) => io("endDelivery", async () => {
    await pool.query(
      `UPDATE sortie_board.deliveries SET status = $3, last_error = coalesce($4, last_error), updated_at = now()
       WHERE effect_id = $1 AND channel = $2 AND status NOT IN ('delivered', 'failed')`,
      [effectId, channel, status, code],
    );
  }),

  failedDeliveries: io("failedDeliveries", async (): Promise<number> => {
    const { rows } = await pool.query<{ count: string }>("SELECT count(*) AS count FROM sortie_board.deliveries WHERE status = 'failed'");
    const inbox = await pool.query<{ count: string }>("SELECT count(*) AS count FROM sortie_board.inbox WHERE reply_status = 'failed' OR status = 'failed'");
    // The Linear table exists only where the Linear bridge is configured.
    const linear = await pool.query<{ present: boolean }>("SELECT to_regclass('sortie_board.linear_starts') IS NOT NULL AS present");
    // Failed replies, failed starts, and sessions whose latest status could not be published (until a newer one is).
    const linearFailed = linear.rows[0]?.present === true
      ? Number((await pool.query<{ count: string }>(
        `SELECT (SELECT count(*) FROM sortie_board.linear_replies WHERE outcome = 'failed' OR reply_status = 'failed')
              + (SELECT count(*) FROM sortie_board.linear_starts WHERE status = 'failed')
              + (SELECT count(*) FROM sortie_board.linear_sessions WHERE failed_version IS NOT NULL AND failed_version > last_version) AS count`,
      )).rows[0]?.count ?? 0) : 0;
    return Number(rows[0]?.count ?? 0) + Number(inbox.rows[0]?.count ?? 0) + linearFailed;
  }),

  // ---- inbound owner messages ----

  /** True the first time; a redelivered event is a no-op. Call before acknowledging the webhook. */
  recordInbound: (message: InboundMessage) => io("recordInbound", async (): Promise<boolean> => {
    const result = await pool.query(
      `INSERT INTO sortie_board.inbox (id, source, slack_team, slack_channel, slack_thread, message_ts, kind, text)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
      [message.id, message.source, message.slack.team, message.slack.channel, message.slack.thread, message.ts, message.kind, message.text],
    );
    return result.rowCount === 1;
  }),

  /** Due rows, oldest first; a thread's later message waits for its earlier one to be handled. */
  claimInbound: (workerId: string, limit = 20, leaseSeconds = 120) => io("claimInbound", async (): Promise<readonly ClaimedInbound[]> => {
    const token = `${workerId}:${randomUUID()}`;
    const { rows } = await pool.query<{ id: string; source: "slack"; slack_team: string; slack_channel: string; slack_thread: string; message_ts: string; kind: string; text: string; status: ClaimedInbound["status"]; reply_text: string | null; attempts: number; claim_token: string }>(
      `WITH due AS (
         SELECT i.id FROM sortie_board.inbox i
         WHERE (i.status = 'received' OR i.reply_status = 'pending') AND i.available_at <= now()
           AND (i.locked_until IS NULL OR i.locked_until <= now())
           AND NOT EXISTS (SELECT 1 FROM sortie_board.inbox earlier WHERE earlier.status = 'received'
             AND earlier.slack_team = i.slack_team AND earlier.slack_channel = i.slack_channel
             AND earlier.slack_thread = i.slack_thread AND earlier.sequence < i.sequence)
         ORDER BY i.sequence FOR UPDATE OF i SKIP LOCKED LIMIT $1
       ) UPDATE sortie_board.inbox i SET claim_token = $2, locked_until = now() + $3 * interval '1 second'
         FROM due WHERE i.id = due.id RETURNING i.*`,
      [limit, token, leaseSeconds],
    );
    return rows.map((row) => ({
      id: row.id, source: row.source, slack: { team: row.slack_team, channel: row.slack_channel, thread: row.slack_thread },
      ts: row.message_ts, kind: row.kind, text: row.text, status: row.status, replyText: row.reply_text, attempts: row.attempts, claimToken: row.claim_token,
    }));
  }),

  /** The message's outcome and the reply it owes, in one write. */
  handledInbound: (id: string, claimToken: string, outcome: string, reply: string | null) => io("handledInbound", async () => {
    await pool.query(
      `UPDATE sortie_board.inbox SET status = 'handled', outcome = $3, reply_text = $4,
         reply_status = CASE WHEN $4::text IS NULL THEN 'none' ELSE 'pending' END, attempts = 0, last_error = NULL
       WHERE id = $1 AND claim_token = $2 AND status = 'received'`, [id, claimToken, outcome, reply],
    );
  }),

  /** A failed attempt: retried later, or, when `final`, a recorded failure with a reply that says so. */
  retryInbound: (id: string, claimToken: string, code: string, delaySeconds: number, final: boolean, reply: string | null = null) => io("retryInbound", async () => {
    await pool.query(
      `UPDATE sortie_board.inbox SET attempts = attempts + 1, last_error = $3, available_at = now() + $4 * interval '1 second',
         claim_token = NULL, locked_until = NULL,
         status = CASE WHEN $5 AND status = 'received' THEN 'failed' ELSE status END,
         outcome = CASE WHEN $5 AND status = 'received' THEN 'failed' ELSE outcome END,
         reply_text = CASE WHEN $5 AND status = 'received' THEN $6 ELSE reply_text END,
         reply_status = CASE WHEN $5 AND status = 'received' AND $6::text IS NOT NULL THEN 'pending'
                             WHEN $5 AND status <> 'received' THEN 'failed' ELSE reply_status END
       WHERE id = $1 AND claim_token = $2`, [id, claimToken, code, delaySeconds, final, reply],
    );
  }),

  repliedInbound: (id: string, claimToken: string) => io("repliedInbound", async () => {
    await pool.query(
      `UPDATE sortie_board.inbox SET reply_status = 'delivered', claim_token = NULL, locked_until = NULL, attempts = 0
       WHERE id = $1 AND claim_token = $2`, [id, claimToken],
    );
  }),

  releaseInbound: (id: string, claimToken: string) => io("releaseInbound", async () => {
    await pool.query("UPDATE sortie_board.inbox SET claim_token = NULL, locked_until = NULL WHERE id = $1 AND claim_token = $2", [id, claimToken]);
  }),

  inbound: (id: string) => io("inbound", async (): Promise<{ status: string; outcome: string | null; replyStatus: string; replyText: string | null; lastError: string | null } | null> => {
    const { rows } = await pool.query<{ status: string; outcome: string | null; reply_status: string; reply_text: string | null; last_error: string | null }>(
      "SELECT status, outcome, reply_status, reply_text, last_error FROM sortie_board.inbox WHERE id = $1", [id],
    );
    const row = rows[0];
    return row === undefined ? null : { status: row.status, outcome: row.outcome, replyStatus: row.reply_status, replyText: row.reply_text, lastError: row.last_error };
  }),

  // ---- liveness ----

  /** Record what was seen; progress only advances when the session's event sequence does. */
  observe: (dispatchId: string, sessionStatus: string, lastEventSeq: number, at: Date, liveness: Liveness | null = null) => io("observe", async (): Promise<Observation> => {
    const { rows } = await pool.query<ObservationRow>(
      `INSERT INTO sortie_board.observations AS o (dispatch_id, session_status, last_event_seq, progressed_at, observed_at, heartbeat_at, activity_label, activity_started_at, models)
       VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (dispatch_id) DO UPDATE SET session_status = EXCLUDED.session_status, observed_at = EXCLUDED.observed_at,
         progressed_at = CASE WHEN EXCLUDED.last_event_seq > o.last_event_seq THEN EXCLUDED.observed_at ELSE o.progressed_at END,
         last_event_seq = GREATEST(o.last_event_seq, EXCLUDED.last_event_seq),
         heartbeat_at = EXCLUDED.heartbeat_at, activity_label = EXCLUDED.activity_label, activity_started_at = EXCLUDED.activity_started_at,
         models = coalesce(EXCLUDED.models, o.models)
       RETURNING session_status, last_event_seq, progressed_at, observed_at, heartbeat_at, activity_label, activity_started_at, models`,
      [dispatchId, sessionStatus, lastEventSeq, at, liveness?.heartbeatAt ?? null, liveness?.activity?.label ?? null, liveness?.activity?.startedAt ?? null, liveness?.models === null || liveness?.models === undefined ? null : JSON.stringify(liveness.models)],
    );
    return toObservation(rows[0]!);
  }),

  observations: (dispatchIds: readonly string[]) => io("observations", async (): Promise<ReadonlyMap<string, Observation>> => {
    if (dispatchIds.length === 0) return new Map();
    const { rows } = await pool.query<ObservationRow & { dispatch_id: string }>(
      "SELECT * FROM sortie_board.observations WHERE dispatch_id = ANY($1::text[])", [dispatchIds],
    );
    return new Map(rows.map((row) => [row.dispatch_id, toObservation(row)]));
  }),

  // ---- pinned status messages ----

  statusMessage: (featureId: string, channel: DeliveryChannel) => io("statusMessage", async (): Promise<{ ref: string | null; hash: string | null; attempts: number } | null> => {
    const { rows } = await pool.query<{ message_ref: string | null; last_hash: string | null; attempts: number }>(
      "SELECT message_ref, last_hash, attempts FROM sortie_board.status_messages WHERE feature_id = $1 AND channel = $2", [featureId, channel],
    );
    return rows[0] === undefined ? null : { ref: rows[0].message_ref, hash: rows[0].last_hash, attempts: rows[0].attempts };
  }),

  /** Recorded after the surface accepted the post or edit; a failure keeps the previous hash so it is retried. */
  recordStatusMessage: (featureId: string, channel: DeliveryChannel, ref: string | null, hash: string | null, error: string | null = null) => io("recordStatusMessage", async () => {
    await pool.query(
      `INSERT INTO sortie_board.status_messages (feature_id, channel, message_ref, last_hash, attempts, last_error) VALUES ($1, $2, $3, $4, CASE WHEN $5::text IS NULL THEN 0 ELSE 1 END, $5)
       ON CONFLICT (feature_id, channel) DO UPDATE SET message_ref = coalesce(EXCLUDED.message_ref, sortie_board.status_messages.message_ref),
         last_hash = CASE WHEN $5::text IS NULL THEN EXCLUDED.last_hash ELSE sortie_board.status_messages.last_hash END,
         attempts = CASE WHEN $5::text IS NULL THEN 0 ELSE sortie_board.status_messages.attempts + 1 END, last_error = $5, updated_at = now()`,
      [featureId, channel, ref, hash, error],
    );
  }),

  clearBlocked: (featureId: string) => io("clearBlocked", async () => {
    await pool.query("UPDATE sortie_board.features SET blocked_generation = NULL, blocked_after = NULL WHERE feature_id = $1", [featureId]);
  }),

  slackDelivered: (effectId: string) => io("slackDelivered", async (): Promise<boolean> => {
    const { rowCount } = await pool.query("SELECT 1 FROM sortie_board.slack_deliveries WHERE effect_id = $1", [effectId]);
    return (rowCount ?? 0) > 0;
  }),

  markSlackDelivered: (effectId: string) => io("markSlackDelivered", async () => {
    await pool.query("INSERT INTO sortie_board.slack_deliveries (effect_id) VALUES ($1) ON CONFLICT DO NOTHING", [effectId]);
  }),

  /** Finished features whose Board task has not been settled yet. Bounded page; repeat until empty. */
  unsettled: io("unsettled", async (): Promise<readonly { featureId: string; taskId: string }[]> => {
    const { rows } = await pool.query<{ feature_id: string; task_id: string }>(
      `SELECT l.feature_id, l.task_id FROM sortie_board.features l
       JOIN sortie_coordinator.features f ON f.id = l.feature_id
       WHERE f.status IN ('reviewed_pr', 'answered', 'canceled') AND l.settled_at IS NULL ORDER BY l.feature_id LIMIT 100`,
    );
    return rows.map((row) => ({ featureId: row.feature_id, taskId: row.task_id }));
  }),

  markSettled: (featureId: string) => io("markSettled", async () => {
    await pool.query("UPDATE sortie_board.features SET settled_at = now() WHERE feature_id = $1", [featureId]);
  }),

  /** Sessions this bridge started that the coordinator still counts as live. */
  liveSessions: io("liveSessions", async (): Promise<number> => {
    const { rows } = await pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sortie_coordinator.features f, jsonb_each(f.state->'tasks') t
       WHERE f.status = 'active' AND t.value->>'status' = 'running'`,
    );
    return Number(rows[0]?.count ?? 0);
  }),

  dispatchesSince: (hours: number) => io("dispatchesSince", async (): Promise<number> => {
    const { rows } = await pool.query<{ count: string }>(
      "SELECT count(*) AS count FROM sortie_coordinator.dispatches WHERE session_id IS NOT NULL AND created_at > now() - $1 * interval '1 hour'",
      [hours],
    );
    return Number(rows[0]?.count ?? 0);
  }),
});

export type Links = ReturnType<typeof makeLinks>;
