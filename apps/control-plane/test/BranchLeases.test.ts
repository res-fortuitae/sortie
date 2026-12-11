import { PktLine } from "@sortie/core";
import { makeMemoryStore } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { makeBranchLeaseStore } from "../src/BranchLeases.ts";

const target = { repo: { owner: "Acme", name: "App" }, branch: "agent/feature-1" };
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const update = (oldSha: string, newSha: string) => [{ oldSha, newSha, ref: `refs/heads/${target.branch}` }];
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

describe("branch write leases", () => {
  test("two independent sessions racing for one branch: exactly one holds it", async () => {
    const leases = makeBranchLeaseStore(await run(makeMemoryStore));
    const results = await run(Effect.all(
      Array.from({ length: 8 }, (_, index) => leases.acquire({ ...target, holder: `session-${index}`, expectedHead: A })),
      { concurrency: "unbounded" },
    ));
    expect(results.filter((result) => result._tag === "Acquired")).toHaveLength(1);
    expect(results.filter((result) => result._tag === "Busy")).toHaveLength(7);
    // Repository names are case-insensitive: the same branch under another spelling is the same lease.
    expect(await run(leases.acquire({ ...target, repo: { owner: "acme", name: "app" }, holder: "someone", expectedHead: A }))).toEqual({ _tag: "Busy" });
  });

  test("only the holder's current generation may push or write its pull request; a release ends it for good", async () => {
    const leases = makeBranchLeaseStore(await run(makeMemoryStore));
    expect(await run(leases.acquire({ ...target, holder: "old", expectedHead: A }))).toEqual({ _tag: "Acquired", generation: 1 });
    // The same session keeps its generation (a new VM of it).
    expect(await run(leases.acquire({ ...target, holder: "old", expectedHead: A }))).toEqual({ _tag: "Acquired", generation: 1 });
    expect(await run(leases.authorizePush({ ...target, holder: "old", generation: 1 }, update(A, B)))).toEqual({ ok: true });
    await run(leases.release({ ...target, holder: "old", generation: 1 }));
    expect(await run(leases.holds({ ...target, holder: "old", generation: 1 }))).toBe(false);
    expect(await run(leases.acquire({ ...target, holder: "new", expectedHead: B }))).toEqual({ _tag: "Acquired", generation: 2 });
    // The old worker's credentials still authorize at the session (e.g. revived): the lease refuses its push.
    const stale = await run(leases.authorizePush({ ...target, holder: "old", generation: 1 }, update(B, C)));
    expect(stale).toMatchObject({ ok: false, reason: expect.stringContaining("write lease") });
    expect(await run(leases.authorizePush({ ...target, holder: "new", generation: 1 }, update(B, C)))).toMatchObject({ ok: false });
    // A session that predates leases has no generation: refused.
    expect(await run(leases.authorizePush({ ...target, holder: "new", generation: null }, update(B, C)))).toMatchObject({ ok: false });
    // A stale holder's release changes nothing.
    await run(leases.release({ ...target, holder: "old", generation: 1 }));
    expect(await run(leases.holds({ ...target, holder: "new", generation: 2 }))).toBe(true);
  });

  test("each push is a compare-and-swap on the head the lease knows; the holder's own last push continues it", async () => {
    const leases = makeBranchLeaseStore(await run(makeMemoryStore));
    await run(leases.acquire({ ...target, holder: "s", expectedHead: A }));
    const holder = { ...target, holder: "s", generation: 1 };
    // Someone moved the branch to C outside Sortie: a push replacing C is not over the expected head A.
    expect(await run(leases.authorizePush(holder, update(C, B)))).toMatchObject({ ok: false, reason: expect.stringContaining("stale head") });
    expect(await run(leases.authorizePush(holder, update(A, B)))).toEqual({ ok: true });
    // B may have landed: it is a valid old value now, and so is A (if it did not land).
    expect(await run(leases.authorizePush(holder, update(B, C)))).toEqual({ ok: true });
    expect(await run(leases.authorizePush(holder, update(A, "d".repeat(40))))).toMatchObject({ ok: false });
  });

  test("a new branch must not exist yet; without an expected head the first push adopts GitHub's", async () => {
    const leases = makeBranchLeaseStore(await run(makeMemoryStore));
    await run(leases.acquire({ ...target, holder: "s", expectedHead: null }));
    const holder = { ...target, holder: "s", generation: 1 };
    expect(await run(leases.authorizePush(holder, update(PktLine.ZERO_SHA, A)))).toEqual({ ok: true });
    expect(await run(leases.authorizePush(holder, update(C, B)))).toMatchObject({ ok: false, reason: expect.stringContaining("stale head") });
    expect(await run(leases.authorizePush(holder, update(A, B)))).toEqual({ ok: true });
  });
});
