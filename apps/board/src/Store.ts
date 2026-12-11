/** Durable local coordination. External effects are at-least-once, never distributed exactly-once. */
import { defaultPolicy, type Effect as CoordinatorEffect, type FeaturePolicy, type FeatureState, type Transition, upgradeFeature } from "@sortie/coordinator";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  operation: Schema.String,
  /** SQLSTATE only; database messages may contain sensitive row values. */
  code: Schema.String,
}) {}

export class StoreConflict extends Schema.TaggedError<StoreConflict>()("StoreConflict", {
  reason: Schema.Literals(["stale_version", "duplicate_feature", "effect_reused", "dispatch_reused", "session_reused", "callback_reused", "unknown_dispatch", "unknown_session", "lease_lost"]),
}) {}

export class StoreInvalidInput extends Schema.TaggedError<StoreInvalidInput>()("StoreInvalidInput", {
  field: Schema.String,
}) {}

type Failure = StoreError | StoreConflict | StoreInvalidInput;

export interface StoredDispatch {
  readonly id: string;
  readonly featureId: string;
  readonly request: Extract<CoordinatorEffect, { type: "Dispatch" }>["dispatch"];
  readonly sessionId: string | null;
  readonly afterSeq: number;
  readonly resumesSession: boolean;
  readonly createdAt: Date;
}

export interface ClaimedEffect {
  readonly id: string;
  readonly featureId: string;
  readonly payload: CoordinatorEffect;
  readonly claimToken: string;
  readonly attempts: number;
  /** Outbox order; a later Status effect of the same feature supersedes an earlier one. */
  readonly sequence: number;
}

export interface ClaimedCallback {
  readonly sessionId: string;
  readonly seq: number;
  readonly payload: unknown;
  readonly claimToken: string;
}

export interface FeaturePage {
  readonly features: readonly FeatureState[];
  readonly nextCursor: string | null;
}

const ddl = `
CREATE SCHEMA IF NOT EXISTS sortie_coordinator;
CREATE TABLE IF NOT EXISTS sortie_coordinator.features (
  id text PRIMARY KEY,
  version bigint NOT NULL CHECK (version > 0),
  status text NOT NULL CHECK (status IN ('active', 'blocked', 'canceled', 'reviewed_pr', 'answered')),
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sortie_coordinator.dispatches (
  id text PRIMARY KEY,
  feature_id text NOT NULL REFERENCES sortie_coordinator.features(id),
  request jsonb NOT NULL,
  session_id text,
  after_seq bigint NOT NULL DEFAULT 0,
  resumes_session boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sortie_coordinator.outbox (
  id text PRIMARY KEY,
  feature_id text NOT NULL REFERENCES sortie_coordinator.features(id),
  payload jsonb NOT NULL,
  completed_at timestamptz,
  available_at timestamptz NOT NULL DEFAULT now(),
  claim_token text,
  locked_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  sequence bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX IF NOT EXISTS outbox_due ON sortie_coordinator.outbox(available_at)
  WHERE completed_at IS NULL;
CREATE TABLE IF NOT EXISTS sortie_coordinator.callbacks (
  session_id text NOT NULL,
  seq bigint NOT NULL CHECK (seq > 0),
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  claim_token text,
  locked_until timestamptz,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS callbacks_pending ON sortie_coordinator.callbacks(received_at)
  WHERE completed_at IS NULL;
ALTER TABLE sortie_coordinator.callbacks DROP CONSTRAINT IF EXISTS callbacks_session_id_fkey;
ALTER TABLE sortie_coordinator.dispatches DROP CONSTRAINT IF EXISTS dispatches_session_id_key;
ALTER TABLE sortie_coordinator.dispatches ADD COLUMN IF NOT EXISTS after_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE sortie_coordinator.dispatches ADD COLUMN IF NOT EXISTS resumes_session boolean NOT NULL DEFAULT false;
ALTER TABLE sortie_coordinator.outbox ADD COLUMN IF NOT EXISTS sequence bigint GENERATED ALWAYS AS IDENTITY;
CREATE INDEX IF NOT EXISTS outbox_feature_order ON sortie_coordinator.outbox(feature_id, sequence)
  WHERE completed_at IS NULL;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'sortie_coordinator.features'::regclass
      AND conname = 'features_status_check' AND pg_get_constraintdef(oid) LIKE '%answered%'
  ) THEN
    ALTER TABLE sortie_coordinator.features DROP CONSTRAINT IF EXISTS features_status_check;
    ALTER TABLE sortie_coordinator.features ADD CONSTRAINT features_status_check
      CHECK (status IN ('active', 'blocked', 'canceled', 'reviewed_pr', 'answered'));
  END IF;
END $$;
`;

const conflict = (reason: StoreConflict["reason"]): never => { throw new StoreConflict({ reason }); };
const invalid = (field: string): never => { throw new StoreInvalidInput({ field }); };
const requireId = (id: string, field: string) => {
  if (!id || id.length > 1024) invalid(field);
};
const integer = (value: number, field: string, min = 1, max = Number.MAX_SAFE_INTEGER) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(field);
};
const failure = (operation: string) => (cause: unknown): Failure => {
  if (cause instanceof StoreError || cause instanceof StoreConflict || cause instanceof StoreInvalidInput) return cause;
  const raw = typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : "unknown";
  return new StoreError({ operation, code: /^[A-Z0-9]{5}$/.test(raw) ? raw : "unknown" });
};
const io = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, Failure> =>
  Effect.tryPromise({ try: run, catch: failure(operation) });

const transaction = async <A>(pool: Pool, run: (client: PoolClient) => Promise<A>): Promise<A> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (cause) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve the operation's original error. */ }
    throw cause;
  } finally {
    client.release();
  }
};

/** Stable keys must survive retry/restart; a duplicate with a different payload is refused. */
export const effectId = (effect: CoordinatorEffect): string => {
  switch (effect.type) {
    case "Dispatch": return `dispatch:${effect.dispatch.id}`;
    case "Note": return `note:${effect.id}`;
    case "Stop": return `stop:${effect.dispatchId}:${effect.sessionId ?? "pending"}`;
    case "Wake": return `wake:${effect.id}`;
    case "Status": return `status:${effect.id}`;
  }
};

/**
 * FIFO lanes per feature: execution (dispatches, stops, timers), notes, and status refreshes. A slow or failing
 * notification never holds up execution, and a rate-limited note never holds up the status.
 */
const LANE = (alias: string) => `(CASE ${alias}.payload->>'type' WHEN 'Note' THEN 1 WHEN 'Status' THEN 2 ELSE 0 END)`;

const enqueue = async (client: PoolClient, featureId: string, effects: readonly CoordinatorEffect[]) => {
  for (const effect of effects) {
    const id = effectId(effect);
    requireId(id, "effect.id");
    if (effect.type === "Dispatch") {
      if (effect.dispatch.featureId !== featureId) invalid("dispatch.featureId");
      const inserted = await client.query(
        `INSERT INTO sortie_coordinator.dispatches AS d (id, feature_id, request) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id
         WHERE d.feature_id = EXCLUDED.feature_id AND d.request = EXCLUDED.request RETURNING id`,
        [effect.dispatch.id, featureId, JSON.stringify(effect.dispatch)],
      );
      if (inserted.rowCount !== 1) conflict("dispatch_reused");
    }
    // A durable timer is due at its own time; everything else at once.
    const due = effect.type === "Wake" ? new Date(Math.max(0, effect.at)) : null;
    const inserted = await client.query(
      `INSERT INTO sortie_coordinator.outbox AS o (id, feature_id, payload, available_at) VALUES ($1, $2, $3::jsonb, coalesce($4::timestamptz, now()))
       ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id
       WHERE o.feature_id = EXCLUDED.feature_id AND o.payload = EXCLUDED.payload RETURNING id`,
      [id, featureId, JSON.stringify(effect), due],
    );
    if (inserted.rowCount !== 1) conflict("effect_reused");
  }
};

/**
 * Pool ownership stays with the runtime. No credentials or connection strings enter this module. Stored features are
 * returned in the current schema: rows written by the fixed-pipeline coordinator are upgraded on read with `policy`
 * (they are rewritten only by their next transition).
 */
export const makeStore = (pool: Pool, options: { readonly policy?: FeaturePolicy } = {}) => {
  const policy = options.policy ?? defaultPolicy;
  const upgrade = (state: FeatureState) => upgradeFeature(state, policy);
  const page = (statuses: readonly string[], afterId = "", limit = 100) => io("listFeatures", async (): Promise<FeaturePage> => {
    integer(limit, "limit", 1, 500);
    const { rows } = await pool.query<{ id: string; state: FeatureState }>(
      `SELECT id, state FROM sortie_coordinator.features WHERE status = ANY($1::text[]) AND id > $2 ORDER BY id LIMIT $3`,
      [statuses, afterId, limit + 1],
    );
    return { features: rows.slice(0, limit).map(({ state }) => upgrade(state)), nextCursor: rows.length > limit ? rows[limit - 1]!.id : null };
  });

  return {
    initialize: io("initialize", async () => { await pool.query(ddl); }),

    /** Hold one database connection for the entire reconciliation/effect pass. */
    withRuntimeLock: <A>(work: () => Promise<A>, lane: "engine" | "linear" = "engine") => io("runtimeLock", async (): Promise<A | null> => {
      const client = await pool.connect();
      let locked = false;
      // Separate lanes so the Linear drain never waits behind a long engine pass; each is single-process.
      const key = lane === "engine" ? 1651470180 : 1651470181;
      try {
        const result = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(1936681844, $1) AS locked", [key]);
        locked = result.rows[0]?.locked === true;
        return locked ? await work() : null;
      } finally {
        if (locked) await client.query("SELECT pg_advisory_unlock(1936681844, $1)", [key]).catch(() => undefined);
        client.release();
      }
    }),

    loadFeature: (id: string) => io("loadFeature", async (): Promise<FeatureState | null> => {
      const { rows } = await pool.query<{ state: FeatureState }>("SELECT state FROM sortie_coordinator.features WHERE id = $1", [id]);
      return rows[0] === undefined ? null : upgrade(rows[0].state);
    }),

    insertFeature: (transition: Transition) => io("insertFeature", () => transaction(pool, async (client) => {
      const { state, effects } = transition;
      requireId(state.id, "feature.id");
      integer(state.version, "feature.version");
      const inserted = await client.query(
        `INSERT INTO sortie_coordinator.features (id, version, status, state) VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (id) DO NOTHING RETURNING id`, [state.id, state.version, state.status, JSON.stringify(state)],
      );
      if (inserted.rowCount !== 1) conflict("duplicate_feature");
      await enqueue(client, state.id, effects);
    })),

    updateFeature: (expectedVersion: number, transition: Transition) => io("updateFeature", () => transaction(pool, async (client) => {
      const { state, effects } = transition;
      integer(expectedVersion, "expectedVersion");
      integer(state.version, "feature.version", expectedVersion);
      // No-op transitions may still owe an effect (e.g. stopping a late duplicate session).
      const updated = await client.query(
        `UPDATE sortie_coordinator.features SET version = $3, status = $4, state = $5::jsonb, updated_at = now()
         WHERE id = $1 AND version = $2 AND ($3 > version OR state = $5::jsonb) RETURNING id`,
        [state.id, expectedVersion, state.version, state.status, JSON.stringify(state)],
      );
      if (updated.rowCount !== 1) conflict("stale_version");
      await enqueue(client, state.id, effects);
    })),

    listActiveFeatures: (afterId?: string, limit?: number) => page(["active"], afterId, limit),
    listFinishedFeatures: (afterId?: string, limit?: number) => page(["reviewed_pr", "answered", "canceled"], afterId, limit),
    listUnfinishedFeatures: (afterId?: string, limit?: number) => page(["active", "blocked"], afterId, limit),
    /** Finished features whose pull request is still worth watching: the head may move after review. */
    listReviewedFeatures: (afterId?: string, limit?: number) => page(["reviewed_pr"], afterId, limit),

    claimEffects: (workerId: string, options: { readonly limit?: number; readonly leaseSeconds?: number } = {}) => io("claimEffects", async (): Promise<readonly ClaimedEffect[]> => {
      requireId(workerId, "workerId");
      const limit = options.limit ?? 20, lease = options.leaseSeconds ?? 60;
      integer(limit, "limit", 1, 500); integer(lease, "leaseSeconds", 1, 3600);
      const token = `${workerId}:${randomUUID()}`;
      const { rows } = await pool.query<{ id: string; feature_id: string; payload: CoordinatorEffect; claim_token: string; attempts: number; sequence: string }>(
        `WITH due AS (
           SELECT o.id FROM sortie_coordinator.outbox o
           WHERE o.completed_at IS NULL AND o.available_at <= now() AND (o.locked_until IS NULL OR o.locked_until <= now())
             -- FIFO per feature within a lane: execution (Dispatch, Stop) never waits behind notification (Note).
             -- Status refreshes are unordered: each renders the current state, and older ones are coalesced away.
             AND ((o.payload->>'type') = 'Status' OR NOT EXISTS (SELECT 1 FROM sortie_coordinator.outbox earlier
               WHERE earlier.feature_id = o.feature_id AND earlier.completed_at IS NULL AND earlier.sequence < o.sequence
                 AND ${LANE("earlier")} = ${LANE("o")}
                 -- A timer waits for its own time without holding up the dispatches and stops queued after it.
                 AND (earlier.payload->>'type') <> 'Wake'))
           ORDER BY o.sequence FOR UPDATE OF o SKIP LOCKED LIMIT $1
         ) UPDATE sortie_coordinator.outbox o SET claim_token = $2, locked_until = now() + $3 * interval '1 second', attempts = attempts + 1
           FROM due WHERE o.id = due.id RETURNING o.id, o.feature_id, o.payload, o.claim_token, o.attempts, o.sequence`,
        [limit, token, lease],
      );
      return rows.map((row) => ({ id: row.id, featureId: row.feature_id, payload: row.payload, claimToken: row.claim_token, attempts: row.attempts, sequence: Number(row.sequence) }));
    }),

    ackEffect: (id: string, claimToken: string) => io("ackEffect", async () => {
      const result = await pool.query(
        `UPDATE sortie_coordinator.outbox SET completed_at = now(), claim_token = NULL, locked_until = NULL
         WHERE id = $1 AND claim_token = $2 AND locked_until > now() AND completed_at IS NULL`, [id, claimToken],
      );
      if (result.rowCount !== 1) conflict("lease_lost");
    }),

    /** `uncounted`: the effect was deferred without being tried (drain, not ready), so the claim's attempt is handed back. */
    retryEffect: (id: string, claimToken: string, delaySeconds = 5, uncounted = false) => io("retryEffect", async () => {
      integer(delaySeconds, "delaySeconds", 0, 86400);
      const result = await pool.query(
        `UPDATE sortie_coordinator.outbox SET available_at = now() + $3 * interval '1 second', claim_token = NULL, locked_until = NULL,
           attempts = CASE WHEN $4::boolean THEN greatest(attempts - 1, 0) ELSE attempts END
         WHERE id = $1 AND claim_token = $2 AND locked_until > now() AND completed_at IS NULL`, [id, claimToken, delaySeconds, uncounted],
      );
      if (result.rowCount !== 1) conflict("lease_lost");
    }),

    /** Whether a later status refresh of this feature is still queued (so this one can be skipped: coalescing). */
    newerStatusQueued: (featureId: string, sequence: number) => io("newerStatusQueued", async (): Promise<boolean> => {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM sortie_coordinator.outbox WHERE feature_id = $1 AND completed_at IS NULL AND sequence > $2 AND payload->>'type' = 'Status' LIMIT 1`,
        [featureId, sequence],
      );
      return (rowCount ?? 0) > 0;
    }),

    getDispatch: (id: string) => io("getDispatch", async (): Promise<StoredDispatch | null> => {
      const { rows } = await pool.query<{ id: string; feature_id: string; request: StoredDispatch["request"]; session_id: string | null; created_at: Date; after_seq: string; resumes_session: boolean }>(
        "SELECT * FROM sortie_coordinator.dispatches WHERE id = $1", [id],
      );
      const row = rows[0];
      return row ? { id: row.id, featureId: row.feature_id, request: row.request, sessionId: row.session_id, createdAt: row.created_at, afterSeq: Number(row.after_seq), resumesSession: row.resumes_session } : null;
    }),

    attachSession: (dispatchId: string, sessionId: string, options: { readonly afterSeq?: number; readonly resume?: boolean } = {}) => io("attachSession", () => transaction(pool, async (client) => {
      requireId(sessionId, "sessionId");
      const afterSeq = options.afterSeq ?? 0;
      integer(afterSeq, "afterSeq", 0);
      // Serialize attachment even if two workers learned the same external session concurrently.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [sessionId]);
      const { rows } = await client.query<{ session_id: string | null; feature_id: string; request: StoredDispatch["request"] }>(
        "SELECT session_id, feature_id, request FROM sortie_coordinator.dispatches WHERE id = $1 FOR UPDATE", [dispatchId],
      );
      const row = rows[0];
      if (!row) return conflict("unknown_dispatch");
      if (row.session_id !== null && row.session_id !== sessionId) conflict("session_reused");
      const existing = await client.query<{ feature_id: string; request: StoredDispatch["request"] }>(
        "SELECT feature_id, request FROM sortie_coordinator.dispatches WHERE session_id = $1 AND id <> $2", [sessionId, dispatchId],
      );
      // A session is reused only to continue the same step of the same feature (legacy: the coder's implementation).
      const sameStep = (other: { feature_id: string; request: StoredDispatch["request"] }) => other.feature_id === row.feature_id
        && (other.request.stepId !== undefined && row.request.stepId !== undefined ? other.request.stepId === row.request.stepId
          : other.request.agent === row.request.agent && (other.request.agent === "coder" || other.request.stage === row.request.stage));
      if (existing.rows.length > 0 && (!options.resume || existing.rows.some((other) => !sameStep(other)))) conflict("session_reused");
      try {
        await client.query("UPDATE sortie_coordinator.dispatches SET session_id = $2, after_seq = GREATEST(after_seq, $3), resumes_session = resumes_session OR $4 WHERE id = $1", [dispatchId, sessionId, afterSeq, options.resume ?? false]);
      } catch (cause) {
        if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "23505") conflict("session_reused");
        throw cause;
      }
    })),

    findDispatchBySession: (sessionId: string) => io("findDispatchBySession", async (): Promise<string | null> => {
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM sortie_coordinator.dispatches WHERE session_id = $1 ORDER BY (request->>'generation')::bigint DESC LIMIT 1", [sessionId]);
      return rows[0]?.id ?? null;
    }),

    /** Only known sessions are accepted. Record before returning HTTP 2xx; process asynchronously. */
    recordCallback: (sessionId: string, seq: number, payload: unknown) => io("recordCallback", () => transaction(pool, async (client) => {
      integer(seq, "seq");
      const known = await client.query("SELECT id FROM sortie_coordinator.dispatches WHERE session_id = $1", [sessionId]);
      if ((known.rowCount ?? 0) < 1) conflict("unknown_session");
      const inserted = await client.query(
        `INSERT INTO sortie_coordinator.callbacks (session_id, seq, payload) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (session_id, seq) DO NOTHING RETURNING seq`, [sessionId, seq, JSON.stringify(payload)],
      );
      if (inserted.rowCount === 1) return true;
      const same = await client.query("SELECT 1 FROM sortie_coordinator.callbacks WHERE session_id = $1 AND seq = $2 AND payload = $3::jsonb", [sessionId, seq, JSON.stringify(payload)]);
      if (same.rowCount !== 1) conflict("callback_reused");
      return false;
    })),

    claimCallbacks: (workerId: string, options: { readonly limit?: number; readonly leaseSeconds?: number } = {}) => io("claimCallbacks", async (): Promise<readonly ClaimedCallback[]> => {
      requireId(workerId, "workerId");
      const limit = options.limit ?? 100, lease = options.leaseSeconds ?? 60;
      integer(limit, "limit", 1, 500); integer(lease, "leaseSeconds", 1, 3600);
      const { rows } = await pool.query<{ session_id: string; seq: string; payload: unknown; claim_token: string }>(
        `WITH due AS (
           SELECT session_id, seq FROM sortie_coordinator.callbacks
           WHERE completed_at IS NULL AND (locked_until IS NULL OR locked_until <= now())
           ORDER BY received_at, session_id, seq FOR UPDATE SKIP LOCKED LIMIT $1
         ) UPDATE sortie_coordinator.callbacks c SET claim_token = $2, locked_until = now() + $3 * interval '1 second'
           FROM due WHERE c.session_id = due.session_id AND c.seq = due.seq RETURNING c.session_id, c.seq, c.payload, c.claim_token`,
        [limit, `${workerId}:${randomUUID()}`, lease],
      );
      return rows.map((row) => ({ sessionId: row.session_id, seq: Number(row.seq), payload: row.payload, claimToken: row.claim_token }));
    }),

    ackCallback: (sessionId: string, seq: number, claimToken: string) => io("ackCallback", async () => {
      const result = await pool.query(
        `UPDATE sortie_coordinator.callbacks SET completed_at = now(), claim_token = NULL, locked_until = NULL
         WHERE session_id = $1 AND seq = $2 AND claim_token = $3 AND locked_until > now() AND completed_at IS NULL`, [sessionId, seq, claimToken],
      );
      if (result.rowCount !== 1) conflict("lease_lost");
    }),

    highestCallback: (sessionId: string) => io("highestCallback", async (): Promise<number> => {
      const { rows } = await pool.query<{ seq: string | null }>("SELECT max(seq) AS seq FROM sortie_coordinator.callbacks WHERE session_id = $1", [sessionId]);
      return Number(rows[0]?.seq ?? 0);
    }),
  };
};

export type Store = ReturnType<typeof makeStore>;
