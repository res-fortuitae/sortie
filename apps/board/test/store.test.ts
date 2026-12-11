import { startFeature, transition } from "@sortie/coordinator";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { effectId, makeStore } from "../src/Store.ts";

// Use an explicitly supplied disposable PostgreSQL database. Never load an env file.
const databaseUrl = process.env["BOARD_TEST_DATABASE_URL"];
const suite = databaseUrl ? describe : describe.skip;

suite("Postgres coordinator persistence", () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 5 });
  const store = makeStore(pool);
  const ids: string[] = [];
  const create = async () => {
    const id = `test_${randomUUID().replaceAll("-", "")}`;
    ids.push(id);
    const initial = startFeature({ id, owner: "owner", repository: "res-fortuitae/sortie-demo", request: "Add a feedback form" });
    await Effect.runPromise(store.insertFeature(initial));
    return initial;
  };

  beforeAll(async () => { await Effect.runPromise(store.initialize); });
  afterAll(async () => {
    try {
      await pool.query("DELETE FROM sortie_coordinator.callbacks WHERE session_id IN (SELECT session_id FROM sortie_coordinator.dispatches WHERE feature_id = ANY($1::text[]))", [ids]);
      await pool.query("DELETE FROM sortie_coordinator.outbox WHERE feature_id = ANY($1::text[])", [ids]);
      await pool.query("DELETE FROM sortie_coordinator.dispatches WHERE feature_id = ANY($1::text[])", [ids]);
      await pool.query("DELETE FROM sortie_coordinator.features WHERE id = ANY($1::text[])", [ids]);
    } finally { await pool.end(); }
  });

  test("CAS and effect conflicts roll back state and durable actions together", async () => {
    const initial = await create();
    const state = initial.state;
    expect(await Effect.runPromise(store.loadFeature(state.id))).toEqual(state);
    const next = transition(state, { type: "OwnerReply", actor: "not-the-owner", eventId: "ignored", text: "not the owner's words" });
    await Effect.runPromise(store.updateFeature(state.version, next));
    const bad = { state: { ...state, version: state.version + 2 }, effects: [{ ...initial.effects[0]!, dispatch: { ...state.tasks[state.active[0]!]!.dispatch, request: "Different command under the same key" } }] };
    const refused = await Effect.runPromise(Effect.flip(store.updateFeature(state.version, bad)));
    expect(refused).toMatchObject({ _tag: "StoreConflict", reason: "dispatch_reused" });
    expect(await Effect.runPromise(store.loadFeature(state.id))).toEqual(state);
    const canceled = transition(state, { type: "Cancel", actor: state.owner, eventId: "cancel-1" });
    await Effect.runPromise(store.updateFeature(state.version, canceled));
    expect(await Effect.runPromise(Effect.flip(store.updateFeature(state.version, canceled)))).toMatchObject({ _tag: "StoreConflict", reason: "stale_version" });
    expect((await Effect.runPromise(store.loadFeature(state.id)))?.status).toBe("canceled");
  });

  test("outbox claims fence concurrent workers and stale acknowledgments", async () => {
    const initial = await create();
    // Limit this test's eligible rows without deleting another test's data.
    await pool.query("UPDATE sortie_coordinator.outbox SET available_at = now() + interval '1 day' WHERE feature_id = ANY($1::text[])", [ids]);
    await pool.query("UPDATE sortie_coordinator.outbox SET available_at = now() WHERE feature_id = $1", [initial.state.id]);
    const [left, right] = await Promise.all([
      Effect.runPromise(store.claimEffects("left")), Effect.runPromise(store.claimEffects("right")),
    ]);
    const claimed = [...left, ...right].filter(({ featureId }) => featureId === initial.state.id);
    expect(claimed).toHaveLength(1);
    const item = claimed[0]!;
    expect(item.id).toBe(effectId(initial.effects[0]!));
    expect(await Effect.runPromise(Effect.flip(store.ackEffect(item.id, "stale-token")))).toMatchObject({ _tag: "StoreConflict", reason: "lease_lost" });
    await Effect.runPromise(store.retryEffect(item.id, item.claimToken, 0));
    const reclaimed = (await Effect.runPromise(store.claimEffects("retry"))).find(({ id }) => id === item.id)!;
    expect(reclaimed.claimToken).not.toBe(item.claimToken);
    expect(reclaimed.attempts).toBe(2);
    expect(await Effect.runPromise(Effect.flip(store.ackEffect(item.id, item.claimToken)))).toMatchObject({ _tag: "StoreConflict", reason: "lease_lost" });
    await Effect.runPromise(store.ackEffect(item.id, reclaimed.claimToken));
    expect((await Effect.runPromise(store.claimEffects("later"))).some(({ id }) => id === item.id)).toBe(false);
  });

  test("session mappings and callback inbox survive new store handles and out-of-order events", async () => {
    const initial = await create();
    const dispatchId = initial.state.active[0]!;
    const sessionId = `session_${randomUUID()}`;
    await Effect.runPromise(store.attachSession(dispatchId, sessionId));
    await Effect.runPromise(store.attachSession(dispatchId, sessionId));
    expect(await Effect.runPromise(Effect.flip(store.attachSession(dispatchId, "different-session")))).toMatchObject({ _tag: "StoreConflict", reason: "session_reused" });
    expect(await Effect.runPromise(store.recordCallback(sessionId, 3, { status: "running" }))).toBe(true);
    expect(await Effect.runPromise(store.recordCallback(sessionId, 1, { status: "starting" }))).toBe(true);
    expect(await Effect.runPromise(store.recordCallback(sessionId, 3, { status: "running" }))).toBe(false);
    expect(await Effect.runPromise(Effect.flip(store.recordCallback(sessionId, 3, { status: "completed" })))).toMatchObject({ _tag: "StoreConflict", reason: "callback_reused" });
    const restarted = makeStore(pool);
    expect(await Effect.runPromise(restarted.highestCallback(sessionId))).toBe(3);
    expect(await Effect.runPromise(restarted.findDispatchBySession(sessionId))).toBe(dispatchId);
    expect((await Effect.runPromise(restarted.getDispatch(dispatchId)))?.sessionId).toBe(sessionId);
    const callbacks = await Effect.runPromise(restarted.claimCallbacks("inbox-worker"));
    expect(callbacks.filter((item) => item.sessionId === sessionId)).toHaveLength(2);
    for (const item of callbacks) await Effect.runPromise(restarted.ackCallback(item.sessionId, item.seq, item.claimToken));
    expect(await Effect.runPromise(restarted.claimCallbacks("inbox-worker"))).toEqual([]);
  });

  test("keyset pagination exposes every active feature beyond one page", async () => {
    const first = await create();
    const second = await create();
    const found = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await Effect.runPromise(store.listActiveFeatures(cursor, 1));
      for (const feature of page.features) found.add(feature.id);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(found.has(first.state.id)).toBe(true);
    expect(found.has(second.state.id)).toBe(true);
  });

  test("initialize migrates a database created before `answered` existed, and is repeatable", async () => {
    const name = `board_migrate_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl, max: 1 });
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(databaseUrl!);
    url.pathname = `/${name}`;
    const old = new Pool({ connectionString: url.toString(), max: 2 });
    try {
      const legacy = makeStore(old);
      await Effect.runPromise(legacy.initialize);
      await old.query("ALTER TABLE sortie_coordinator.features DROP CONSTRAINT features_status_check");
      await old.query("ALTER TABLE sortie_coordinator.features ADD CONSTRAINT features_status_check CHECK (status IN ('active', 'blocked', 'canceled', 'reviewed_pr'))");
      const initial = startFeature({ id: "legacy_feature", owner: "owner", repository: "res-fortuitae/sortie-demo", request: "How does retry work?" });
      await Effect.runPromise(legacy.insertFeature(initial));
      const answered = transition(initial.state, { type: "AgentFinished", dispatchId: initial.state.active[0]!, result: { status: "answered", summary: "Exponentially." } });
      expect(answered.state.status).toBe("answered");
      expect(await Effect.runPromise(Effect.flip(legacy.updateFeature(initial.state.version, answered)))).toMatchObject({ _tag: "StoreError", code: "23514" });
      const migrated = makeStore(old);
      await Effect.runPromise(migrated.initialize);
      await Effect.runPromise(migrated.initialize);
      await Effect.runPromise(migrated.updateFeature(initial.state.version, answered));
      expect((await Effect.runPromise(migrated.loadFeature("legacy_feature")))?.status).toBe("answered");
    } finally {
      await old.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    }
  });
});
