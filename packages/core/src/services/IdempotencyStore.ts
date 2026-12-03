/** Exactly-once acceptance of requests and webhook deliveries. */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { storeFamily, type DurableStore, type StoreError, remove } from "./DurableStore.ts";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** A claim whose owner died is claimable again after this. */
export const CLAIM_LEASE_MS = 60 * 1000;

const Entry = Schema.Struct({
  bodyHash: Schema.String,
  claimId: Schema.Int,
  claimedAt: Schema.Int,
  expiresAt: Schema.Int,
  /** The recorded answer; `null` while the first request runs. */
  result: Schema.NullOr(Schema.Json),
  done: Schema.Boolean,
});
type Entry = typeof Entry.Type;

/** Same key, different request. */
export class IdempotencyKeyReused extends Schema.TaggedError<IdempotencyKeyReused>()("IdempotencyKeyReused", {
  scope: Schema.String,
  key: Schema.String,
}) {}

export type Claim =
  /** Do the work, then `complete` (or `release`) with this `claimId`. */
  | { readonly _tag: "Claimed"; readonly claimId: number }
  /** Already done. */
  | { readonly _tag: "Replay"; readonly result: Schema.Json }
  /** Another request is doing it. */
  | { readonly _tag: "InProgress" };

export interface ClaimRequest {
  /** Namespace, e.g. `http:board`, `delivery:linear`. */
  readonly scope: string;
  readonly key: string;
  /** sha256 of the request; for a delivery, any constant. */
  readonly bodyHash: string;
}

export interface ClaimRef {
  readonly scope: string;
  readonly key: string;
  readonly claimId: number;
}

type Decision = { readonly _tag: "Reused" } | Claim;

/** Pure: what a claim at `now` finds, and the entry to store (if it changes). */
export const decideClaim = (
  current: Option.Option<Entry>,
  bodyHash: string,
  now: number,
): readonly [Decision, Option.Option<Entry>] => {
  const live = Option.filter(current, (entry) => entry.expiresAt > now);
  const previousId = Option.match(current, { onNone: () => 0, onSome: (entry) => entry.claimId });
  const claim = (): readonly [Decision, Option.Option<Entry>] => {
    const claimId = previousId + 1;
    const entry: Entry = {
      bodyHash,
      claimId,
      claimedAt: now,
      expiresAt: now + IDEMPOTENCY_TTL_MS,
      result: null,
      done: false,
    };
    return [{ _tag: "Claimed", claimId }, Option.some(entry)];
  };
  if (Option.isNone(live)) return claim();
  const entry = live.value;
  if (entry.bodyHash !== bodyHash) return [{ _tag: "Reused" }, Option.none()];
  if (entry.done) return [{ _tag: "Replay", result: entry.result }, Option.none()];
  return now - entry.claimedAt < CLAIM_LEASE_MS ? [{ _tag: "InProgress" }, Option.none()] : claim();
};

export class IdempotencyStore extends Context.Service<
  IdempotencyStore,
  {
    readonly claim: (request: ClaimRequest) => Effect.Effect<Claim, IdempotencyKeyReused | StoreError>;
    /** Record the answer. False when the claim was lost to a newer one. */
    readonly complete: (claim: ClaimRef, result: Schema.Json) => Effect.Effect<boolean, StoreError>;
    /** The work failed: let a retry claim it at once. */
    readonly release: (claim: ClaimRef) => Effect.Effect<void, StoreError>;
    /** Let the key be claimed again at once, even after `complete`. */
    readonly forget: (key: Pick<ClaimRef, "scope" | "key">) => Effect.Effect<void, StoreError>;
    /** Drop expired entries; returns how many. */
    readonly expire: Effect.Effect<number, StoreError>;
  }
>()("@sortie/core/IdempotencyStore") {}

const ENTRIES = storeFamily("idem:", Entry);
const entryKey = (ref: { readonly scope: string; readonly key: string }) =>
  ENTRIES.key(`${encodeURIComponent(ref.scope)}/${encodeURIComponent(ref.key)}`);

export const makeIdempotencyStore = (store: DurableStore): IdempotencyStore["Service"] =>
  IdempotencyStore.of({
    claim: (request) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const decision = yield* store.modify(entryKey(request), (current) => decideClaim(current, request.bodyHash, now));
        if (decision._tag === "Reused") {
          return yield* new IdempotencyKeyReused({ scope: request.scope, key: request.key });
        }
        return decision;
      }),
    complete: (claim, result) =>
      store.modify(entryKey(claim), (current) =>
        Option.match(
          Option.filter(current, (entry) => entry.claimId === claim.claimId && !entry.done),
          {
            onNone: () => [false, Option.none()] as const,
            onSome: (entry) => [true, Option.some({ ...entry, result, done: true })] as const,
          },
        ),
      ),
    release: (claim) =>
      store.modify(entryKey(claim), (current) => [
        undefined,
        Option.map(
          Option.filter(current, (entry) => entry.claimId === claim.claimId && !entry.done),
          // Kept with its lease over, so its claimId stays used.
          (entry) => ({ ...entry, claimedAt: 0 }),
        ),
      ]),
    forget: (key) =>
      store.modify(entryKey(key), (current) => [
        undefined,
        Option.map(current, (entry) => ({ ...entry, claimedAt: -CLAIM_LEASE_MS, result: null, done: false })),
      ]),
    expire: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const expired = (yield* store.list(ENTRIES)).filter((entry) => entry.value.expiresAt <= now);
      if (expired.length > 0) yield* store.write(expired.map((entry) => remove(ENTRIES.key(entry.suffix))));
      return expired.length;
    }),
  });
