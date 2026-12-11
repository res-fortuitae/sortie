/**
 * Write leases per repository branch, in the owner's Durable Object (the deployment-wide store: no extra binding).
 *
 * One session holds a branch at a time, across every requester (Board, Slack, HTTP, GitHub). Every write path the
 * control plane offers checks the lease: the git proxy before it forwards a push, the GitHub MCP tools before a pull
 * request is opened or edited, and the session engine before its pull request lane writes. GitHub tokens never leave
 * the Worker, so a session that does not hold the current generation cannot write the branch at all.
 *
 * Each push is also a compare-and-swap against the head the lease knows: the push's old value must be the lease's head
 * (or the commit of this holder's last forwarded push). GitHub then applies the update only if the ref still has that
 * old value, so a moved branch is never overwritten, and a stale writer's in-flight push can at worst make the new
 * holder's next push fail (refused, never lost).
 */
import { DurableStore, PktLine } from "@sortie/core";
import { BranchLeases, type LeaseAcquired, type LeaseTarget, LeaseUnavailable } from "@sortie/session";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OwnerStore } from "./OwnerStores.ts";

export const BranchLease = Schema.Struct({
  holder: Schema.String,
  generation: Schema.Int,
  /** The head the next push must replace; `null`: the branch must not exist yet. Meaningless unless `headKnown`. */
  head: Schema.NullOr(Schema.String),
  /** False until the holder's first push when it was taken without an expected head: that push adopts GitHub's head. */
  headKnown: Schema.Boolean,
  /** The new value of the holder's last forwarded push: it may have landed, so it is also a valid old value. */
  pending: Schema.NullOr(Schema.String),
  released: Schema.Boolean,
  at: Schema.Int,
});
export type BranchLease = typeof BranchLease.Type;

const LEASES = DurableStore.storeFamily("branch-lease:", BranchLease);

/** Repository names are case-insensitive on GitHub; branch names are not. */
export const leaseName = ({ repo, branch }: LeaseTarget): string =>
  `${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}:${branch}`;

const SHA = /^[0-9a-f]{40,64}$/;

/** Pure: what acquiring does to the stored lease. */
export const acquireLease = (
  current: Option.Option<BranchLease>,
  request: { readonly holder: string; readonly expectedHead: string | null },
  now: number,
): readonly [LeaseAcquired, Option.Option<BranchLease>] => {
  if (Option.isSome(current) && !current.value.released) {
    // Kept by the same session (a new VM of it): the same generation; its old VM's bearer is dead already.
    return current.value.holder === request.holder
      ? [{ _tag: "Acquired", generation: current.value.generation }, Option.none()]
      : [{ _tag: "Busy" }, Option.none()];
  }
  const expected = request.expectedHead?.toLowerCase() ?? null;
  const generation = (Option.isSome(current) ? current.value.generation : 0) + 1;
  return [
    { _tag: "Acquired", generation },
    Option.some({
      holder: request.holder,
      generation,
      head: expected !== null && SHA.test(expected) ? expected : null,
      headKnown: expected !== null && SHA.test(expected),
      pending: null,
      released: false,
      at: now,
    }),
  ];
};

export type PushVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Pure: whether `holder`'s push of `updates` (already scoped to its branch) may go upstream, and the lease after it. */
export const decideLeasedPush = (
  current: Option.Option<BranchLease>,
  holder: { readonly sessionKey: string; readonly generation: number | null },
  updates: ReadonlyArray<PktLine.RefUpdate>,
  now: number,
): readonly [PushVerdict, Option.Option<BranchLease>] => {
  if (holder.generation === null) {
    return [{ ok: false, reason: "this session has no write lease for the branch (it started before leases existed); nothing was pushed" }, Option.none()];
  }
  if (Option.isNone(current)) return [{ ok: false, reason: "the branch has no write lease; nothing was pushed" }, Option.none()];
  const lease = current.value;
  if (lease.released || lease.holder !== holder.sessionKey || lease.generation !== holder.generation) {
    return [{ ok: false, reason: "the branch's write lease is held by another session (or was released); nothing was pushed" }, Option.none()];
  }
  const update = updates[0];
  if (update === undefined || updates.length !== 1) return [{ ok: false, reason: "a push must update exactly the session branch" }, Option.none()];
  const old = update.oldSha.toLowerCase();
  const next = update.newSha.toLowerCase();
  const allowed = new Set<string>([lease.head ?? PktLine.ZERO_SHA, ...(lease.pending === null ? [] : [lease.pending])]);
  if (lease.headKnown && !allowed.has(old)) {
    const expected = lease.head === null ? "no branch" : lease.head.slice(0, 12);
    return [{ ok: false, reason: `stale head: the push replaces ${old.slice(0, 12)}, but the branch is expected at ${expected}; nothing was overwritten` }, Option.none()];
  }
  // The client saw `old` as the branch's head: what it replaces is confirmed, what it brings may land.
  return [{ ok: true }, Option.some({ ...lease, head: old === PktLine.ZERO_SHA ? null : old, headKnown: true, pending: next, at: now })];
};

export interface BranchLeaseStoreShape {
  readonly acquire: BranchLeases["Service"]["acquire"];
  readonly release: BranchLeases["Service"]["release"];
  readonly holds: BranchLeases["Service"]["holds"];
  /** Check and record a push before it is forwarded; refused pushes change nothing. */
  readonly authorizePush: (
    target: LeaseTarget & { readonly holder: string; readonly generation: number | null },
    updates: ReadonlyArray<PktLine.RefUpdate>,
  ) => Effect.Effect<PushVerdict, LeaseUnavailable>;
}

/** The control plane's view of the leases (git proxy, MCP tools, session engine). */
export class BranchLeaseStore extends Context.Service<BranchLeaseStore, BranchLeaseStoreShape>()(
  "@sortie/control-plane/BranchLeaseStore",
) {}

const unavailable = (error: DurableStore.StoreError) => new LeaseUnavailable({ message: `the branch lease store failed (${error.operation})` });

export const makeBranchLeaseStore = (store: DurableStore.DurableStore): BranchLeaseStoreShape => {
  const keyOf = (target: LeaseTarget) => LEASES.key(leaseName(target));
  return {
    acquire: (request) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => store.modify(keyOf(request), (current) => acquireLease(current, request, now))),
        Effect.mapError(unavailable),
      ),
    release: (request) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          store.modify(keyOf(request), (current) =>
            Option.isSome(current) && current.value.holder === request.holder && current.value.generation === request.generation && !current.value.released
              ? [undefined, Option.some({ ...current.value, released: true, pending: null, at: now })]
              : [undefined, Option.none()],
          ),
        ),
        Effect.asVoid,
        Effect.mapError(unavailable),
      ),
    holds: (request) =>
      store.get(keyOf(request)).pipe(
        Effect.map((current) =>
          Option.isSome(current) && !current.value.released && current.value.holder === request.holder && current.value.generation === request.generation,
        ),
        Effect.mapError(unavailable),
      ),
    authorizePush: (request, updates) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          store.modify(keyOf(request), (current) =>
            decideLeasedPush(current, { sessionKey: request.holder, generation: request.generation }, updates, now),
          ),
        ),
        Effect.mapError(unavailable),
      ),
  };
};

export const layerBranchLeaseStore: Layer.Layer<BranchLeaseStore, never, OwnerStore> = Layer.effect(
  BranchLeaseStore,
  Effect.map(OwnerStore, makeBranchLeaseStore),
);

/** The session engine's part of it. */
export const layerBranchLeases: Layer.Layer<BranchLeases, never, BranchLeaseStore> = Layer.effect(
  BranchLeases,
  Effect.map(BranchLeaseStore, ({ acquire, release, holds }) => BranchLeases.of({ acquire, release, holds })),
);
