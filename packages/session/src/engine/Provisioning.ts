/** Bringing up the VM of an admitted session, one step at a time. */
import { AgentRegistry, CredentialCooldowns, isRetryableSandboxError, SandboxLedger, SandboxProvider, START_LIMIT_COOLDOWN, startLimitResetAt, type SandboxId, type SessionErrorCode } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { autoStopSeconds, backoff, Timing } from "../Limits.ts";
import * as Machine from "../Machine.ts";
import { buildStartRequest } from "../Prompt.ts";
import type { SessionRecord } from "../Record.ts";
import { EnvironmentCatalog, GitIdentities, SessionSecrets, SessionSettings } from "../services.ts";
import { actorOf, RunCredentials } from "./Credentials.ts";
import { workdirOf } from "./Repository.ts";
import { bounded } from "./Bounded.ts";
import { type Op, SessionCommit } from "./SessionCommit.ts";

export class Provisioning extends Context.Service<
  Provisioning,
  {
    readonly create: (record: SessionRecord) => Op<unknown>;
    readonly register: (record: SessionRecord) => Op<unknown>;
    readonly await: (sandboxId: SandboxId) => Op<unknown>;
    readonly start: (sandboxId: SandboxId) => Op<unknown>;
  }
>()("@sortie/session/Provisioning") {}

export const layerProvisioning = Layer.effect(
  Provisioning,
  Effect.gen(function* () {
    const { commit, input: storedInput, sealedToken } = yield* SessionCommit;
    const provider = yield* SandboxProvider;
    const ledger = yield* SandboxLedger;
    const agents = yield* AgentRegistry;
    const environments = yield* EnvironmentCatalog;
    const settings = yield* SessionSettings;
    const identities = yield* GitIdentities;
    const credentials = yield* RunCredentials;
    const secrets = yield* SessionSecrets;
    const cooldowns = yield* CredentialCooldowns;

    /** Every session waits for the same reset: record it once, so queued sessions wait instead of trying. */
    const startLimited = (message: string) =>
      Effect.gen(function* () {
        const until = startLimitResetAt(message, yield* Clock.currentTimeMillis);
        yield* cooldowns.extend(START_LIMIT_COOLDOWN, { until, reason: "boat_start_limit" }).pipe(Effect.ignore);
        return yield* commit((s) => Machine.waitForStarts(s, until));
      });

    const createVm = (record: SessionRecord) =>
      bounded(
        "create",
        provider.create({
          idempotencyKey: `${record.key}:${record.provisions}`,
          sessionKey: record.key,
          environmentId: record.environment,
          autoStopSeconds: autoStopSeconds(record.limits),
          ...(record.auth === "boat" ? { boatCredentials: true } : {}),
        }),
      ).pipe(
        Effect.matchEffect({
          onSuccess: (sandbox) => commit((s, now) => Machine.created(s, record.provisions, sandbox.sandboxId, now)),
          onFailure: (error) =>
            error._tag === "SandboxStartLimited" ? startLimited(error.message) : commit((s, now) => {
              const code: SessionErrorCode =
                error._tag === "SandboxNoCapacity" || error._tag === "SandboxRateLimited" ? "no_capacity" : "provision_failed";
              const message = `The sandbox could not be created: ${error.message}`;
              if (!isRetryableSandboxError(error)) return Machine.fail(s, code, message, now);
              const delay = backoff(Timing.createBackoffMs, s.record.provision?.attempts ?? 0);
              const hinted = error._tag === "SandboxRateLimited" ? (error.retryAfterMs ?? 0) : 0;
              return Machine.provisionRetry(s, Math.max(delay, hinted), { code, message }, now);
            }),
        }),
      );

    const registerVm = (record: SessionRecord) =>
      record.vm === null
        ? Effect.void
        : ledger
            .register({
              sessionKey: record.key,
              sandboxId: record.vm.sandboxId,
              environmentId: record.environment,
              deadline: record.vm.deadlineAt,
            })
            .pipe(
              Effect.matchEffect({
                onSuccess: () =>
                  commit((s) => (record.vm === null ? s : Machine.updateVm(s, record.vm.sandboxId, { registered: true }))),
                onFailure: () => commit((s, now) => Machine.provisionRetry(s, Timing.pollMs, null, now)),
              }),
            );

    const awaitVm = (sandboxId: SandboxId) =>
      bounded("get", provider.get(sandboxId)).pipe(
        Effect.matchEffect({
          onSuccess: (sandbox) =>
            commit((s, now) =>
              sandbox.state === "ready"
                ? Machine.updateVm(s, sandboxId, { ready: true })
                : sandbox.state === "starting"
                  ? Machine.provisionRetry(s, Timing.pollMs, null, now)
                  : Machine.vmGone(s, sandboxId, sandbox.reason ?? sandbox.state, now),
            ),
          onFailure: (error) =>
            commit((s, now) =>
              error._tag === "SandboxNotFound"
                ? Machine.vmGone(s, sandboxId, "deleted", now)
                : Machine.provisionRetry(s, Timing.pollMs, null, now),
            ),
        }),
      );

    const startRunner = (sandboxId: SandboxId) =>
      Effect.gen(function* () {
        const frozen = yield* commit(Machine.freezePrompts);
        const input = yield* storedInput;
        if (frozen === null || frozen.record.status !== "provisioning" || Option.isNone(input)) return null;
        const { record } = frozen;
        const environment = environments.get(record.environment);
        const bundle = yield* agents.get(record.agent).pipe(Effect.option);
        const sealed = yield* sealedToken;
        const token = Option.isNone(sealed) ? Option.none() : yield* secrets.open(sealed.value).pipe(Effect.option);
        if (environment === undefined || Option.isNone(bundle) || Option.isNone(token)) {
          return yield* commit((s, now) => Machine.fail(s, "internal", "The session cannot be started again.", now));
        }
        const actor = actorOf(record, input.value);
        const credential = yield* credentials.model(record.auth, actor);
        if (credential._tag === "Missing") {
          return yield* commit((s, now) => Machine.fail(s, credential.code, credential.message, now));
        }
        const request = buildStartRequest({
          record,
          input: input.value,
          digests: frozen.digests,
          followUps: record.prompts.slice(0, record.provision?.includedPrompts ?? 0),
          vmOrigin: Option.getOrElse(settings.vmOrigin, () => record.origin),
          token: token.value,
          bundle: bundle.value,
          oauthToken: credential.oauth,
          mcpServers: yield* credentials.mcpServers(record.key, bundle.value.spec.mcp),
          workdir: workdirOf(environment, record.repo),
          setupCommands: environment.setupCommands,
          git: yield* identities.resolve(actor, record.repo),
        });
        return yield* bounded(
          "startRunner",
          provider.startRunner({ sandboxId, environmentId: record.environment, request }),
        ).pipe(
          Effect.matchEffect({
            onSuccess: () => commit(Machine.started),
            onFailure: (error) =>
              commit((s, now) =>
                error._tag === "SandboxNotFound"
                  ? Machine.vmGone(s, sandboxId, "deleted", now)
                  : isRetryableSandboxError(error)
                    ? Machine.provisionRetry(s, Timing.pollMs, null, now)
                    : s.record.status === "provisioning"
                      ? Machine.fail(s, "provision_failed", `The runner could not be started: ${error.message}`, now)
                      : s,
              ),
          }),
        );
      });

    return Provisioning.of({
      create: createVm,
      register: registerVm,
      await: awaitVm,
      start: (sandboxId) =>
        startRunner(sandboxId).pipe(
          Effect.catchTag("StoreError", () => commit((s, now) => Machine.provisionRetry(s, Timing.pollMs, null, now))),
        ),
    });
  }),
);
