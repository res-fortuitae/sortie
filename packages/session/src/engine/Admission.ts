/** Whether a queued session may have a VM now: agent, budget, cooldown, credential, slot. */
import { AgentRegistry, CredentialCooldowns, Crypto, Ids, SessionSlots, START_LIMIT_COOLDOWN } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { effectiveLimits, Timing } from "../Limits.ts";
import * as Machine from "../Machine.ts";
import type { SessionRecord, SessionState } from "../Record.ts";
import { patch } from "../machine/State.ts";
import { BranchLeases, EnvironmentCatalog, ModelKeys, SessionSecrets, SessionSettings } from "../services.ts";
import { actorOf, RunCredentials } from "./Credentials.ts";
import { type Op, SessionCommit } from "./SessionCommit.ts";

export class Admission extends Context.Service<
  Admission,
  { readonly admit: (record: SessionRecord) => Op<unknown> }
>()("@sortie/session/Admission") {}

export const layerAdmission = Layer.effect(
  Admission,
  Effect.gen(function* () {
    const { commit, input: storedInput } = yield* SessionCommit;
    const agents = yield* AgentRegistry;
    const environments = yield* EnvironmentCatalog;
    const settings = yield* SessionSettings;
    const cooldowns = yield* CredentialCooldowns;
    const credentials = yield* RunCredentials;
    const modelKeys = yield* ModelKeys;
    const slots = yield* SessionSlots;
    const ids = yield* Ids;
    const secrets = yield* SessionSecrets;
    const leases = yield* BranchLeases;

    /**
     * A pushing session holds its branch's write lease before it gets a VM. Another live holder is waited for (it is
     * given back once that session is terminal), at most `Timing.leaseWaitMs`, then the session fails
     * `work_target_busy`: two sessions never write one branch.
     */
    const holdLease = (record: SessionRecord, now: number) =>
      Effect.gen(function* () {
        const expectedHead = record.pushed && record.headSha !== null ? record.headSha : record.expectedHead ?? null;
        const result = yield* leases
          .acquire({ repo: record.repo, branch: record.branch, holder: record.key, expectedHead })
          .pipe(Effect.result);
        if (result._tag === "Failure") {
          yield* Effect.logWarning(`session ${record.key}: the branch lease is unavailable`, result.failure.message);
          yield* commit((s, at) => Machine.postpone(s, at + Timing.storeRetryMs));
          return false;
        }
        if (result.success._tag === "Acquired") {
          const { generation } = result.success;
          yield* commit((s) => Machine.leaseHeld(s, generation));
          return true;
        }
        const since = record.leaseWaitSince ?? now;
        if (now - since >= Timing.leaseWaitMs) {
          yield* commit((s, at) =>
            Machine.fail(s, "work_target_busy", `Another session still holds the write lease of \`${record.branch}\`; nothing was started.`, at),
          );
          return false;
        }
        yield* commit((s, at) =>
          Machine.postpone(patch(s, { leaseWaitSince: since }), at + Timing.slotRetryMs, {
            _tag: "Thought",
            text: `Waiting for another session to finish writing \`${record.branch}\`.`,
            ephemeral: true,
          }),
        );
        return false;
      });

    const admit = (record: SessionRecord) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const input = yield* storedInput;
        if (Option.isNone(input)) return yield* commit((s, at) => Machine.fail(s, "internal", "The session's task is missing.", at));
        const actor = actorOf(record, input.value);

        const bundle = yield* agents.get(record.nextAgent ?? record.agent).pipe(Effect.option);
        const environment = environments.get(record.environment);
        if (Option.isNone(bundle) || environment === undefined || bundle.value.spec.environment !== record.environment) {
          return yield* commit((s, at) => Machine.fail(s, "unknown_agent", "The session's agent no longer exists.", at));
        }
        const limits = effectiveLimits(
          bundle.value.spec.limits,
          environment.limits,
          Option.getOrUndefined(settings.maxSessionSeconds),
        );
        // Reads the same record again, so a prompt that arrived meanwhile is kept.
        const as = (state: SessionState) =>
          state.record.nextAgent === null || state.record.nextAgent === bundle.value.spec.name
            ? Machine.switchAgent(state, bundle.value, limits)
            : state;
        if (record.costUsd >= limits.maxBudgetUsd) {
          return yield* commit((s, at) =>
            Machine.fail(as(s), "budget_exhausted", `The session's budget of $${limits.maxBudgetUsd.toFixed(2)} is used up.`, at),
          );
        }

        // The provider's VM starts are used up: wait for them in the queue, without trying (and without a slot).
        const starts = yield* cooldowns.get(START_LIMIT_COOLDOWN);
        if (Option.isSome(starts) && starts.value.until > now) {
          const { until } = starts.value;
          return yield* commit((s) => Machine.queueForStarts(s, until));
        }

        const credentialId = Machine.credentialOf({ ...record, auth: bundle.value.spec.auth });
        const cooldown = yield* cooldowns.get(credentialId);
        if (Option.isSome(cooldown)) {
          const { until } = cooldown.value;
          return yield* commit((s, at) =>
            Machine.postpone(s, Math.min(until, at + Timing.cooldownPollMs), {
              _tag: "RateLimited",
              text: "Waiting for Claude's usage limit to reset.",
              resetsAt: until,
            }),
          );
        }

        const credential = yield* credentials.model(bundle.value.spec.auth, actor);
        if (credential._tag === "Missing") {
          const url =
            bundle.value.spec.auth === "api_key" ? yield* modelKeys.settingsUrl(actor, record.origin) : null;
          return yield* commit((s, at) =>
            s.record.status !== "queued"
              ? s
              : Machine.fail(
                  url === null ? s : Machine.askForKey(s, url, credential.message),
                  credential.code,
                  credential.message,
                  at,
                ),
          );
        }

        if (bundle.value.spec.git.push && !(yield* holdLease(record, now))) return;

        const slot = yield* slots.acquire(record.key).pipe(Effect.result);
        if (slot._tag === "Failure") {
          if (slot.failure._tag === "StoreError") return yield* Effect.fail(slot.failure);
          return yield* commit((s, at) =>
            Machine.postpone(s, at + Timing.slotRetryMs, {
              _tag: "Thought",
              text: "Waiting for another session to finish.",
              ephemeral: true,
            }),
          );
        }

        const token = yield* ids.sessionToken;
        const hash = yield* Crypto.sha256Hex(Redacted.value(token));
        const sealed = yield* secrets.seal(token);
        const expiresIn = credential.expiresAt === null ? null : credential.expiresAt - now;
        return yield* commit((s, at) => {
          const held = Machine.slotHeld(s, true);
          // Stopped while waiting: the slot is released with the rest.
          if (s.record.status !== "queued") return held;
          const ready = as(held);
          const warned =
            expiresIn !== null && expiresIn <= Timing.tokenWarningMs
              ? Machine.warnExpiry(
                  ready,
                  `The Claude subscription token expires in ${Math.max(1, Math.ceil(expiresIn / 86_400_000))} day(s).`,
                )
              : ready;
          return { state: Machine.admit(warned, hash, at), sealedToken: sealed };
        });
      });

    return Admission.of({
      admit: (record) =>
        admit(record).pipe(
          Effect.catchTag("StoreError", (error) =>
            Effect.logWarning(`session ${record.key}: admission failed`, error).pipe(
              Effect.andThen(commit((s, now) => Machine.postpone(s, now + Timing.storeRetryMs))),
            ),
          ),
        ),
    });
  }),
);
