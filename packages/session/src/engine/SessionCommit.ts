/** The session's record: loaded, changed one transition at a time, and everything that follows a change. */
import {
  type DurableStore as Store,
  DurableStore,
  EventOutbox,
  RunnerChannel,
  SessionStore,
} from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Machine from "../Machine.ts";
import { DIGESTS, INPUT, RECORD, type SessionInput, type SessionRecord, type SessionState, TOKEN } from "../Record.ts";

export type Op<A> = Effect.Effect<A, Store.StoreError>;

/** A transition, and what is stored with it. */
export interface Next {
  readonly state: SessionState;
  readonly sealedToken?: string;
}

/** Run after a commit that left work due now. Without one, the alarm does that work. */
export const Wake = Context.Reference<Effect.Effect<void>>("@sortie/session/Wake", { defaultValue: () => Effect.void });

export class SessionCommit extends Context.Service<
  SessionCommit,
  {
    readonly load: Op<SessionState | null>;
    readonly input: Op<Option.Option<SessionInput>>;
    /** Of the current VM. */
    readonly sealedToken: Op<Option.Option<string>>;
    /** Store a new session, unless there is one: that one, then. */
    readonly create: (
      input: SessionInput,
      make: (now: number) => SessionState,
    ) => Op<{ readonly state: SessionState; readonly created: boolean }>;
    /** One transition, committed atomically; its events, commands and alarm follow. */
    readonly commit: (f: (state: SessionState, now: number) => SessionState | Next) => Op<SessionState | null>;
    /** The same, unless it changes nothing. */
    readonly commitIf: (f: (state: SessionState, now: number) => SessionState) => Op<SessionState | null>;
    /** Append what a crash kept from the log, and arm the alarm no earlier than `floor`. */
    readonly rearm: (floor: number) => Op<void>;
    /** Nothing can be read: look again then. */
    readonly rearmBlind: (at: number) => Op<void>;
    readonly forget: Op<void>;
  }
>()("@sortie/session/SessionCommit") {}

export const layerSessionCommit: Layer.Layer<SessionCommit, never, SessionStore | EventOutbox | RunnerChannel> =
  Layer.effect(
    SessionCommit,
    Effect.gen(function* () {
      const store = yield* SessionStore;
      const outbox = yield* EventOutbox;
      const channel = yield* RunnerChannel;
      const lock = yield* Semaphore.make(1);

      const load: Op<SessionState | null> = Effect.gen(function* () {
        const record = yield* store.get(RECORD);
        if (Option.isNone(record)) return null;
        const digests = yield* store.get(DIGESTS);
        return { record: record.value, digests: Option.getOrElse(digests, () => []) };
      });

      /** Append what a commit recorded. `eventSeq` makes a repeat after a crash a no-op. */
      const flush = (record: SessionRecord) =>
        Effect.gen(function* () {
          if (record.pendingEvents.length === 0) return;
          const { lastSeq } = yield* outbox.state;
          for (const { seq, body } of record.pendingEvents) {
            if (seq > lastSeq) yield* outbox.append({ sessionKey: record.key, body, metadata: record.metadata });
          }
        });

      const dueAt = (record: SessionRecord) =>
        Effect.gen(function* () {
          const delivery = Option.getOrNull(yield* outbox.nextDueAt);
          const own = Machine.nextDueAt(record);
          return own === null ? delivery : delivery === null ? own : Math.min(own, delivery);
        });

      const arm = (record: SessionRecord, floor = 0) =>
        dueAt(record).pipe(Effect.flatMap((at) => store.setAlarm(at === null ? null : Math.max(at, floor))));

      const wake = (record: SessionRecord): Op<void> =>
        Effect.gen(function* () {
          const at = yield* dueAt(record);
          if (at !== null && at <= (yield* Clock.currentTimeMillis)) yield* yield* Wake;
        });

      const commit: SessionCommit["Service"]["commit"] = (f) =>
        lock
          .withPermits(1)(
            Effect.gen(function* () {
              const before = yield* load;
              if (before === null) return null;
              const now = yield* Clock.currentTimeMillis;
              yield* flush(before.record);
              const result = f({ ...before, record: Machine.flushed(before).record }, now);
              const { state: changed, sealedToken }: Next = "state" in result ? result : { state: result };
              const after = Machine.touched(changed, now);
              const ended = before.record.tokenHash !== null && after.record.tokenHash === null;
              yield* store.write([
                DurableStore.put(RECORD, after.record),
                ...(after.digests === before.digests ? [] : [DurableStore.put(DIGESTS, after.digests)]),
                ...(ended ? [DurableStore.remove(TOKEN)] : []),
                ...(sealedToken === undefined ? [] : [DurableStore.put(TOKEN, sealedToken)]),
              ]);
              yield* flush(after.record);
              if (ended) yield* channel.close("session ended");
              else {
                const sent = before.record.commandSeq;
                yield* Effect.forEach(
                  after.record.commands.filter((entry) => entry.seq > sent),
                  (entry) => channel.send(entry),
                  { discard: true },
                );
              }
              yield* arm(after.record);
              return after;
            }),
          )
          .pipe(Effect.tap((after) => (after === null ? Effect.void : wake(after.record))));

      return SessionCommit.of({
        load,
        input: store.get(INPUT),
        sealedToken: store.get(TOKEN),
        create: (input, make) =>
          lock
            .withPermits(1)(
              Effect.gen(function* () {
                const existing = yield* load;
                if (existing !== null) return { state: existing, created: false };
                const state = make(yield* Clock.currentTimeMillis);
                yield* store.write([DurableStore.put(RECORD, state.record), DurableStore.put(INPUT, input)]);
                yield* arm(state.record);
                return { state, created: true };
              }),
            )
            .pipe(Effect.tap(({ state, created }) => (created ? wake(state.record) : Effect.void))),
        commit,
        commitIf: (f) =>
          Effect.gen(function* () {
            const state = yield* load;
            if (state === null) return null;
            const now = yield* Clock.currentTimeMillis;
            return f(state, now) === state ? state : yield* commit(f);
          }),
        rearm: (floor) =>
          Effect.gen(function* () {
            const state = yield* load;
            if (state === null) return;
            yield* flush(state.record);
            yield* arm(state.record, floor);
          }),
        rearmBlind: (at) => store.setAlarm(at),
        forget: lock.withPermits(1)(Effect.andThen(store.removeAll, store.setAlarm(null))),
      });
    }),
  );
