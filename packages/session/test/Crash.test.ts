/** The object dies at every single storage write, before and after it took effect. */
import { type DurableStore, SessionSlots, SessionStore } from "@sortie/core";
import { TestRunnerChannel, TestSandboxes } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { pushed, scenario, type Session, startEvent, turn, World } from "./harness.ts";

/** Kill the `n`th write (0: none). */
const crashAt = (n: number, applied: boolean) =>
  Effect.gen(function* () {
    const store = yield* SessionStore;
    const write = store.write;
    let count = 0;
    Object.assign(store, {
      write: (writes: ReadonlyArray<DurableStore.StoreWrite>) =>
        Effect.suspend(() => {
          count += 1;
          const crash = Effect.die(new Error("the object was evicted"));
          return count !== n ? write(writes) : applied ? Effect.andThen(write(writes), crash) : crash;
        }),
    });
    return { writes: () => count };
  });

const frames = [
  { _tag: "Hello", runnerVersion: "t" },
  { _tag: "Thought", text: "hm", ephemeral: false },
  pushed(),
  turn(),
];

/** A runner that resends what is not acknowledged. */
const deliver = (session: Session, seq: number, frame: object) =>
  Effect.gen(function* () {
    const channel = yield* TestRunnerChannel;
    for (let attempt = 0; attempt < 5; attempt++) {
      yield* session.raw({ ...frame, seq }).pipe(Effect.ignoreCause);
      yield* session.settle;
      if ((yield* channel.acked).some((acked) => acked >= seq)) return;
    }
    throw new Error(`frame ${seq} was never acknowledged`);
  });

const life = (n: number, applied: boolean) =>
  scenario(
    (session) =>
      Effect.gen(function* () {
        const { writes } = yield* crashAt(n, applied);
        // The queue redelivers a start that failed.
        yield* session
          .call((engine) => engine.start(startEvent(), "https://sortie.test"))
          .pipe(Effect.catchCause(() => session.call((engine) => engine.start(startEvent(), "https://sortie.test"))));
        yield* session.settle;
        // Crashed alarms re-arm half a minute later.
        yield* session.pass(31_000);
        yield* (yield* TestRunnerChannel).setConnected(true);
        for (const [index, frame] of frames.entries()) yield* deliver(session, index + 1, frame);
        yield* session.pass(31_000);
        yield* (yield* TestSandboxes).completeDeletions;
        yield* session.pass(20 * 60_000);

        const sandboxes = yield* TestSandboxes;
        const record = yield* session.record;
        const seqs = (yield* (yield* World).delivered).map((event) => event.seq);
        return {
          writes: writes(),
          status: record.status,
          deletions: record.deletions.length,
          live: (yield* sandboxes.live).length,
          created: (yield* sandboxes.terminated).length,
          tags: yield* session.tags,
          ordered: seqs.every((seq, index) => index === 0 || seq >= seqs[index - 1]!),
          last: seqs.at(-1),
          slotFree: Option.isSome(yield* (yield* SessionSlots).acquire(record.key).pipe(Effect.option)),
          token: JSON.stringify(record).includes("tok_"),
        };
      }),
    { restart: true, slots: 1 },
  );

describe("eviction", () => {
  test("at any write, the session ends the same", async () => {
    const reference = await life(0, false);
    expect(reference).toMatchObject({
      status: "completed",
      deletions: 0,
      live: 0,
      created: 1,
      tags: ["Thought", "Link", "TurnCompleted", "Completed"],
      ordered: true,
      last: 4,
      slotFree: true,
      token: false,
    });
    expect(reference.writes).toBeGreaterThan(15);
    for (let n = 1; n <= reference.writes; n++) {
      for (const applied of [false, true]) {
        const { writes: _writes, ...result } = await life(n, applied);
        const { writes: _reference, ...expected } = reference;
        expect({ n, applied, ...result }).toEqual({ n, applied, ...expected });
      }
    }
  }, 60_000);
});
