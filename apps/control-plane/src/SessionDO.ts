/**
 * The session engine: one Durable Object per agent session, named
 * `sessionKey(ref)`.
 *
 *   queued ──▶ provisioning ──▶ running ──(idle alarm)──▶ idle ──(prompt)──▶ queued …
 *     │  ▲          │              │
 *     │  └─resume── awaiting_credentials (no model key; settings link sent)
 *     │             │              ├──(Failed / provision error / timeout)──▶ failed
 *     │             │              ├──(stop)──▶ stopping ──▶ terminated
 *     └─(no slot)───┴──────────────┴──(hard deadline)──▶ completed
 *
 * Every resting status (idle, completed, failed, terminated) holds no VM and
 * no tenant slot; a later prompt re-provisions on the same branch. The single
 * storage alarm is recomputed (`nextAlarmAt`) after every state change.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  ControlCommand,
  Crypto,
  Integrations,
  Limits,
  loadSettings,
  RunnerEventJson,
  sessionKey,
  tenantKey,
} from "@lca/core";
import type { InboundEvent, Reporter, SessionStarted } from "@lca/core";
import { environments, routeEnvironment } from "@lca/environments";
import { GitHub } from "@lca/github";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { settingsUrl } from "./Links.ts";
import { bindSessionVmOps, SessionVmBindings, type SessionVmOps } from "./Microvms.ts";
import RegistryDO from "./RegistryDO.ts";
import type { ProxyGrant, SessionSummary } from "./Rpc.ts";
import { applyRunnerEvent, type PullRequestRef } from "./RunnerEvents.ts";
import {
  accrueCost,
  branchName,
  buildStartRequest,
  dueTimer,
  effectiveLimits,
  gitIdentity,
  initialPrompt,
  LIVE,
  nextAlarmAt,
  pullRequestBody,
  pullRequestTitle,
  RESTING,
  type SessionRecord,
  type SessionStatus,
} from "./SessionModel.ts";
import { ControlPlaneServices } from "./Services.ts";
import { registryStub, tenantLookup } from "./Stubs.ts";
import TenantDO from "./TenantDO.ts";
import { githubUserToken } from "./Tokens.ts";
import { requestUrl } from "./Upstream.ts";

const RECORD_KEY = "session";
const RUNNER_TAG = "runner";
const AUTH_TOKEN_MINUTES = 60;

/** AWS-side idle policy: generous, so a VM making only outbound calls is not suspended. */
export const VM_IDLE_POLICY = {
  maxIdleDurationSeconds: 1800,
  suspendedDurationSeconds: 300,
  autoResumeEnabled: true,
} as const;

const noopReporter = (source: string): Reporter => {
  const log = (what: string) => () => Effect.logWarning(`no integration "${source}" to report ${what}`);
  return {
    thought: log("thought"),
    action: log("action"),
    response: log("response"),
    error: log("error"),
    requestAuth: log("requestAuth"),
    addLink: log("addLink"),
  };
};

const summarize = (record: SessionRecord): SessionSummary => ({
  sessionKey: record.key,
  status: record.status,
  microvmId: record.vm?.microvmId ?? null,
});

const describe = (cause: unknown): string => {
  const text = cause instanceof Error ? cause.message : String(cause);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
};

class StartRejected extends Error {
  readonly _tag = "StartRejected";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

class ProvisionAborted extends Error {
  readonly _tag = "ProvisionAborted";
}

export default class SessionDO extends Cloudflare.DurableObject<SessionDO>()(
  "SessionDO",
  Effect.gen(function* () {
    // ── construction phase: settings, sibling objects, MicroVM bindings ──
    const settings = yield* loadSettings;
    const state = yield* Cloudflare.DurableObjectState;
    const tenants = tenantLookup(yield* TenantDO);
    const registry = registryStub(yield* RegistryDO);
    const vmOps = new Map<string, SessionVmOps>();
    for (const spec of environments) vmOps.set(spec.id, yield* bindSessionVmOps(spec));
    const specs = new Map(environments.map((spec) => [spec.id, spec] as const));

    const services = ControlPlaneServices(settings, tenants);

    return Effect.gen(function* () {
      // ── instance phase ──
      const context = yield* Layer.build(services);
      const integrations = Context.get(context, Integrations);
      const github = Context.get(context, GitHub);
      const http = Context.get(context, HttpClient.HttpClient);
      const secret = Redacted.value(settings.encryptionKey);
      const storage = state.storage;
      /** Serializes runner-event handling (PR state is read-modify-written). */
      const eventLock = Semaphore.makeUnsafe(1);

      const load = storage.get<SessionRecord>(RECORD_KEY).pipe(Effect.map((r) => r ?? null));

      const reschedule = (record: SessionRecord) =>
        Effect.gen(function* () {
          const at = nextAlarmAt(record);
          const current = yield* storage.getAlarm();
          if (at === null) {
            if (current !== null) yield* storage.deleteAlarm();
          } else if (current !== at) {
            yield* storage.setAlarm(Math.max(at, Date.now() + 1));
          }
        });

      /** Atomic read-modify-write (no I/O between get and put) + alarm. */
      const update = (f: (record: SessionRecord) => SessionRecord) =>
        Effect.gen(function* () {
          const current = yield* load;
          if (!current) return null;
          const next = f(current);
          if (next === current) return current;
          const stamped: SessionRecord = { ...next, updatedAt: Date.now() };
          yield* storage.put(RECORD_KEY, stamped);
          yield* reschedule(stamped);
          return stamped;
        });

      const reporterFor = (record: SessionRecord): Reporter =>
        integrations.get(record.source)?.reporter({
          source: record.source,
          tenantId: record.tenantId,
          externalSessionId: record.externalSessionId,
          meta: record.meta,
        }) ?? noopReporter(record.source);

      const report = (label: string, effect: Effect.Effect<void, unknown>) =>
        effect.pipe(Effect.catchCause((cause) => Effect.logWarning(`reporter.${label} failed`, cause)));

      const tenantOf = (record: SessionRecord) => tenants(record.source, record.tenantId);

      const publicBase = (record: SessionRecord) => Option.getOrElse(settings.publicUrl, () => record.origin);
      const vmOrigin = (record: SessionRecord) => Option.getOrElse(settings.vmPublicUrl, () => record.origin);

      // ── runner channel ──

      const runnerSockets = state.getWebSockets(RUNNER_TAG);

      const sendToRunner = (command: ControlCommand) =>
        Effect.gen(function* () {
          const sockets = yield* runnerSockets;
          if (sockets.length === 0) return false;
          const encoded = JSON.stringify(command);
          for (const socket of sockets) yield* socket.send(encoded);
          return true;
        });

      const closeRunner = (code: number, reason: string) =>
        Effect.gen(function* () {
          for (const socket of yield* runnerSockets) yield* socket.close(code, reason).pipe(Effect.ignore);
        });

      // ── teardown: never leak a VM, a slot or a registry entry ──

      const teardown = (target: SessionStatus) =>
        Effect.gen(function* () {
          const record = yield* load;
          if (!record) return;
          if (record.vm) {
            const ops = vmOps.get(record.envId);
            if (ops) {
              yield* ops
                .terminate(record.vm.microvmId)
                .pipe(Effect.catchCause((cause) => Effect.logError(`terminate ${record.vm?.microvmId} failed`, cause)));
            }
          }
          yield* registry.unregister(record.key).pipe(Effect.catchCause((c) => Effect.logError("unregister failed", c)));
          yield* tenantOf(record)
            .releaseSlot(record.key)
            .pipe(Effect.catchCause((c) => Effect.logError("releaseSlot failed", c)));
          yield* closeRunner(1000, "session ended");
          yield* update((r) => ({
            ...r,
            status: RESTING.has(r.status) ? r.status : target,
            vm: null,
            tokenHash: null,
            pendingTurns: 0,
          }));
        });

      // ── provisioning ──

      const waitRunning = (ops: SessionVmOps, microvmId: string, timeoutSeconds: number) =>
        ops.state(microvmId).pipe(
          Effect.flatMap((vm): Effect.Effect<void, { readonly retry: boolean; readonly state: string }> =>
            vm.state === "RUNNING"
              ? Effect.void
              : vm.state === "PENDING"
                ? Effect.fail({ retry: true, state: vm.state })
                : Effect.fail({ retry: false, state: `${vm.state}${vm.reason ? ` (${vm.reason})` : ""}` }),
          ),
          Effect.retry({
            while: (error) => typeof error === "object" && error !== null && "retry" in error && error.retry === true,
            schedule: Schedule.spaced("1 second"),
            times: timeoutSeconds,
          }),
          Effect.mapError((error) =>
            typeof error === "object" && error !== null && "state" in error
              ? new Error(`microvm did not become RUNNING: ${String(error.state)}`)
              : error,
          ),
        );

      /**
       * POST the StartRequest, retrying while the VM endpoint warms up. A 409
       * means an earlier attempt already started this runner (lost response).
       * A 400 (invalid request) is not retried.
       */
      const postStart = (endpoint: string, headers: Record<string, string>, body: unknown) =>
        http
          .execute(
            HttpClientRequest.post(`https://${endpoint}/start`).pipe(
              HttpClientRequest.setHeaders(headers),
              HttpClientRequest.bodyJsonUnsafe(body),
            ),
          )
          .pipe(
            Effect.flatMap((response) =>
              response.status < 300 || response.status === 409
                ? Effect.void
                : response.text.pipe(
                    Effect.orElseSucceed(() => ""),
                    Effect.flatMap((text) =>
                      Effect.fail(new StartRejected(response.status, `runner /start returned ${response.status}: ${text.slice(0, 300)}`)),
                    ),
                  ),
            ),
            Effect.retry({
              while: (error) => !(error instanceof StartRejected && error.status === 400),
              schedule: Schedule.spaced("2 seconds"),
              times: 15,
            }),
          );

      const stillProvisioning = load.pipe(
        Effect.flatMap((r) =>
          r?.status === "provisioning" ? Effect.succeed(r) : Effect.fail(new ProvisionAborted("session left provisioning")),
        ),
      );

      const launch = (record: SessionRecord, sessionToken: string, prompt: string, git: ReturnType<typeof gitIdentity>) =>
        Effect.gen(function* () {
          const spec = specs.get(record.envId);
          const ops = vmOps.get(record.envId);
          if (!spec || !ops) return yield* Effect.fail(new Error(`unknown environment ${record.envId}`));

          const vm = yield* ops.run({
            maximumDurationInSeconds: record.limits.maxSessionSeconds,
            idlePolicy: { ...VM_IDLE_POLICY },
          });
          const startedAt = Date.now();
          const deadlineAt = startedAt + record.limits.maxSessionSeconds * 1000;
          const withVm = yield* update((r) => ({
            ...r,
            vm: { microvmId: vm.microvmId, endpoint: vm.endpoint, startedAt, deadlineAt },
            provisions: r.provisions + 1,
          }));
          yield* registry.register({ sessionKey: record.key, microvmId: vm.microvmId, envId: record.envId, deadline: deadlineAt });
          // A stop that raced the launch saw no VM: abort so teardown reaps it.
          if (withVm?.status !== "provisioning") return yield* Effect.fail(new ProvisionAborted("stopped during launch"));

          yield* waitRunning(ops, vm.microvmId, record.limits.provisionTimeoutSeconds);
          const current = yield* stillProvisioning;
          const headers = yield* ops.authHeaders(vm.microvmId, AUTH_TOKEN_MINUTES);
          const start = buildStartRequest({
            record: current,
            vmOrigin: vmOrigin(current),
            sessionToken,
            workdir: spec.workdir,
            setupCommands: spec.setupCommands,
            model: spec.model ?? settings.anthropic.model,
            git,
            prompt,
          });
          yield* postStart(vm.endpoint, headers, start);
          const now = Date.now();
          yield* update((r) =>
            r.status === "provisioning" ? { ...r, status: "running", lastActivityAt: now, lastInteractionAt: now } : r,
          );
          yield* Effect.logInfo(`session ${record.key} running on ${vm.microvmId}`);
        });

      const provision = Effect.gen(function* () {
        const record = yield* load;
        if (!record || record.status !== "queued") return;
        const reporter = reporterFor(record);
        const tenant = tenantOf(record);

        if (!(yield* tenant.acquireSlot(record.key, Limits.maxConcurrentSessionsPerTenant))) {
          yield* report(
            "error",
            reporter.error(
              `Concurrency limit reached: this workspace already runs ${Limits.maxConcurrentSessionsPerTenant} agent sessions. Try again when one finishes.`,
            ),
          );
          yield* update((r) => (r.status === "queued" ? { ...r, status: "failed", error: "concurrency limit" } : r));
          return;
        }

        const modelKey = yield* tenant.resolveModelKey(record.requester.id);
        if (!modelKey) {
          yield* tenant.releaseSlot(record.key);
          const url = yield* settingsUrl(secret, publicBase(record), {
            source: record.source,
            tenantId: record.tenantId,
            userId: record.requester.id,
            sessionKey: record.key,
          });
          yield* report(
            "requestAuth",
            reporter.requestAuth({
              url,
              providerName: "Anthropic",
              body: "This workspace has no Anthropic API key yet. Add your own key (or ask an admin to set a workspace key) and the session will start automatically.",
              userId: record.requester.id,
            }),
          );
          yield* update((r) => (r.status === "queued" ? { ...r, status: "awaiting_credentials" } : r));
          return;
        }

        const linked = (yield* tenant.getGitHub(record.requester.id))?.identity ?? null;
        const bot = linked
          ? { name: "", email: "" }
          : yield* github.botIdentity.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("botIdentity failed; using app slug", cause).pipe(
                  Effect.as({
                    name: `${settings.github.appSlug}[bot]`,
                    email: `${settings.github.appSlug}[bot]@users.noreply.github.com`,
                  }),
                ),
              ),
            );
        const git = gitIdentity({ linked, bot, requester: record.requester });

        const sessionToken = Crypto.randomToken();
        const tokenHash = yield* Crypto.sha256Hex(sessionToken);
        const now = Date.now();
        const started = yield* update((r) =>
          r.status === "queued"
            ? {
                ...r,
                status: "provisioning",
                provisionStartedAt: now,
                tokenHash,
                vmCostUsd: 0,
                queuedPrompts: [],
                pendingTurns: 1,
                lastActivityAt: now,
                lastInteractionAt: now,
                error: null,
              }
            : r,
        );
        // Only the caller whose token was stored owns this launch.
        if (started?.status !== "provisioning" || started.tokenHash !== tokenHash) return;
        const prompt = initialPrompt(started, record.queuedPrompts);

        yield* launch(started, sessionToken, prompt, git).pipe(
          Effect.onError((cause) =>
            Effect.gen(function* () {
              const message = describe(Cause.squash(cause));
              yield* Effect.logError(`provisioning ${record.key} failed`, cause);
              const latest = yield* load;
              // A stop (or timeout) already decided the outcome.
              if (latest?.status === "provisioning") {
                yield* report("error", reporter.error(`Could not start the sandbox. ${message}`));
                yield* update((r) => ({ ...r, error: message }));
              }
              yield* teardown("failed");
            }),
          ),
        );
      }).pipe(Effect.catchCause((cause) => Effect.logError("provision crashed", cause)));

      const provisionInBackground = state.waitUntil(provision);

      // ── pull requests ──

      const ensurePullRequest = (branch: string) =>
        Effect.gen(function* () {
          const record = yield* load;
          if (!record) return undefined;
          const repo = { owner: record.repo.owner, name: record.repo.name };
          const userToken = yield* githubUserToken(tenantOf(record), github, record.requester.id);
          const installationToken = github.installationToken(repo).pipe(Effect.map((t) => t.token));
          const openOrCreate = (token: string) =>
            Effect.gen(function* () {
              const existing = yield* github.findOpenPullRequest(token, { ...repo, head: branch });
              if (Option.isSome(existing)) return existing.value;
              return yield* github.createPullRequest(token, {
                ...repo,
                head: branch,
                base: record.repo.baseBranch,
                title: pullRequestTitle(record.task),
                body: pullRequestBody(record),
                draft: false,
              });
            });
          const pr = userToken
            ? yield* openOrCreate(userToken).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("PR as user failed; retrying as the app", cause).pipe(
                    Effect.andThen(installationToken),
                    Effect.flatMap(openOrCreate),
                  ),
                ),
              )
            : yield* installationToken.pipe(Effect.flatMap(openOrCreate));
          return { number: pr.number, url: pr.url } satisfies PullRequestRef;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("could not open the pull request", cause).pipe(Effect.as(undefined)),
          ),
        );

      // ── runner events ──

      const onConnected = Effect.gen(function* () {
        const record = yield* update((r) => (r.status === "provisioning" ? { ...r, status: "running" } : r));
        if (!record || record.queuedPrompts.length === 0) return;
        for (const text of record.queuedPrompts) {
          if (!(yield* sendToRunner({ _tag: "Prompt", text }))) return;
        }
        const now = Date.now();
        yield* update((r) => ({
          ...r,
          queuedPrompts: r.queuedPrompts.slice(record.queuedPrompts.length),
          pendingTurns: r.pendingTurns + record.queuedPrompts.length,
          lastInteractionAt: now,
        }));
      });

      const onRunnerMessage = (text: string) =>
        Effect.gen(function* () {
          const decoded = Schema.decodeUnknownOption(RunnerEventJson)(text);
          if (Option.isNone(decoded)) {
            yield* Effect.logWarning(`ignoring malformed runner event: ${text.slice(0, 200)}`);
            return;
          }
          const record = yield* load;
          if (!record || !record.vm) return;
          const applied = yield* applyRunnerEvent(
            decoded.value,
            { prUrl: record.prUrl, prNumber: record.prNumber },
            { reporter: reporterFor(record), ensurePullRequest },
          );
          const now = Date.now();
          const directive = applied.directive;
          yield* update((r) => ({
            ...r,
            prUrl: applied.state.prUrl,
            prNumber: applied.state.prNumber,
            lastActivityAt: now,
            ...(directive._tag === "TurnCompleted"
              ? { ...accrueCost(r, directive.costUsd), pendingTurns: Math.max(0, r.pendingTurns - 1), lastInteractionAt: now }
              : {}),
          }));
          if (directive._tag === "Connected") yield* onConnected;
          // The runner's final turn after a Stop: its work is pushed and reported.
          if (directive._tag === "TurnCompleted" && record.status === "stopping") yield* finishStop;
          if (directive._tag === "Terminate") {
            yield* update((r) => ({ ...r, error: directive.message }));
            yield* teardown("failed");
          }
        });

      // ── stop ──

      const stoppedMessage = (record: SessionRecord) =>
        record.prUrl ? `Stopped. Work so far is in ${record.prUrl}.` : `Stopped. Any pushed work is on \`${record.branch}\`.`;

      /**
       * End a stop: reap the VM, then pick up prompts that arrived while
       * stopping (they start a fresh VM on the same branch).
       */
      const finishStop = Effect.gen(function* () {
        yield* teardown("terminated");
        const after = yield* load;
        if (after && after.queuedPrompts.length > 0 && RESTING.has(after.status)) {
          yield* update((r) => (RESTING.has(r.status) ? requeue(r) : r));
          yield* provisionInBackground;
        }
      });

      // ── timers ──

      const onTimer = Effect.gen(function* () {
        const record = yield* load;
        if (!record) return;
        const due = dueTimer(record, Date.now());
        const reporter = reporterFor(record);
        switch (due) {
          case null:
            yield* reschedule(record);
            return;
          case "queued-kick":
            yield* provisionInBackground;
            return;
          case "provision-timeout":
            yield* report("error", reporter.error("Timed out starting the sandbox. Send a new message to retry."));
            yield* update((r) => ({ ...r, error: "provision timeout" }));
            yield* teardown("failed");
            return;
          case "idle":
            yield* Effect.logInfo(`session ${record.key} idle; terminating its VM`);
            yield* teardown("idle");
            return;
          case "deadline":
            yield* report(
              "error",
              reporter.error(
                `The sandbox reached its ${Math.round(record.limits.maxSessionSeconds / 3600)}h limit and was shut down. Work so far is on \`${record.branch}\`; send a message to continue.`,
              ),
            );
            yield* teardown("completed");
            return;
          case "stop-timeout":
            // The runner never confirmed the stop: report it ourselves.
            yield* report("response", reporter.response(stoppedMessage(record)));
            yield* finishStop;
            return;
        }
      });

      const verifyToken = (record: SessionRecord | null, token: string | undefined) =>
        Effect.gen(function* () {
          if (!record || !record.tokenHash || !token || !LIVE.has(record.status)) return false;
          return Crypto.timingSafeEqual(yield* Crypto.sha256Hex(token), record.tokenHash);
        });

      const requeue = (r: SessionRecord): SessionRecord => ({ ...r, status: "queued" });

      // ── RPC surface ──

      return {
        start: (event: InboundEvent, origin: string) =>
          Effect.gen(function* () {
            if (event._tag !== "SessionStarted") return null;
            const existing = yield* load;
            if (existing) return summarize(existing);
            const started: SessionStarted = event;
            const spec = routeEnvironment(started.hints);
            const now = Date.now();
            const record: SessionRecord = {
              key: sessionKey(started),
              source: started.source,
              tenantId: started.tenantId,
              externalSessionId: started.externalSessionId,
              status: "queued",
              requester: started.requester,
              task: started.task,
              hints: started.hints,
              meta: started.meta,
              origin,
              envId: spec.id,
              repo: { owner: spec.repo.owner, name: spec.repo.name, baseBranch: spec.repo.baseBranch },
              branch: branchName(started.task, started.externalSessionId),
              limits: effectiveLimits(spec.limits, {
                idleSeconds: Option.getOrUndefined(settings.limitOverrides.idleSeconds),
                maxSessionSeconds: Option.getOrUndefined(settings.limitOverrides.maxSessionSeconds),
              }),
              vm: null,
              tokenHash: null,
              queuedPrompts: [],
              prUrl: null,
              prNumber: null,
              pendingTurns: 0,
              costUsd: 0,
              vmCostUsd: 0,
              provisions: 0,
              createdAt: now,
              updatedAt: now,
              provisionStartedAt: null,
              lastActivityAt: now,
              lastInteractionAt: now,
              stopRequestedAt: null,
              error: null,
            };
            yield* storage.put(RECORD_KEY, record);
            yield* reschedule(record);
            yield* Effect.logInfo(`session ${record.key} → env ${spec.id}, branch ${record.branch}, tenant ${tenantKey(record.source, record.tenantId)}`);
            yield* provisionInBackground;
            return summarize(record);
          }),

        prompt: (event: InboundEvent, _origin: string) =>
          Effect.gen(function* () {
            if (event._tag !== "UserPrompted") return null;
            const record = yield* load;
            // Not created yet (queue reordering): fail so the queue retries.
            if (!record) return yield* Effect.die(new Error(`unknown session ${sessionKey(event)}`));
            const text = event.body;
            if (record.status === "running" && (yield* sendToRunner({ _tag: "Prompt", text }))) {
              const now = Date.now();
              const next = yield* update((r) => ({ ...r, pendingTurns: r.pendingTurns + 1, lastInteractionAt: now }));
              return next && summarize(next);
            }
            const resting = RESTING.has(record.status);
            const next = yield* update((r) => {
              const queued = { ...r, queuedPrompts: [...r.queuedPrompts, text] };
              return RESTING.has(r.status) ? requeue(queued) : queued;
            });
            if (resting) yield* provisionInBackground;
            return next && summarize(next);
          }),

        stop: () =>
          Effect.gen(function* () {
            const record = yield* load;
            if (!record) return null;
            if (RESTING.has(record.status) && !record.vm) return summarize(record);
            if (record.status === "stopping") return summarize(record);
            const now = Date.now();
            // Mark first so the runner's final TurnCompleted is seen as the stop's end.
            yield* update((r) => ({ ...r, status: "stopping", stopRequestedAt: now, queuedPrompts: [] }));
            const delivered =
              record.status === "running" &&
              (yield* sendToRunner({ _tag: "Stop" }).pipe(Effect.orElseSucceed(() => false)));
            if (!delivered) {
              // No runner to wind down (queued / provisioning / awaiting credentials):
              // reap now. Otherwise the runner pushes, reports "Stopped." and its
              // TurnCompleted ends the stop (or the stop-timeout alarm does).
              yield* teardown("terminated");
              yield* report("response", reporterFor(record).response(stoppedMessage(record)));
            }
            const final = yield* load;
            return final && summarize(final);
          }),

        resume: () =>
          Effect.gen(function* () {
            const record = yield* load;
            if (!record) return null;
            if (record.status !== "awaiting_credentials") return summarize(record);
            const next = yield* update((r) => (r.status === "awaiting_credentials" ? requeue(r) : r));
            yield* provisionInBackground;
            return next && summarize(next);
          }),

        authorize: (token: string) =>
          Effect.gen(function* () {
            const record = yield* load;
            if (!record || !(yield* verifyToken(record, token))) return null;
            return {
              sessionKey: record.key,
              source: record.source,
              tenantId: record.tenantId,
              requesterId: record.requester.id,
              repo: { owner: record.repo.owner, name: record.repo.name },
              branch: record.branch,
              costUsd: record.costUsd,
              maxBudgetUsd: record.limits.maxBudgetUsd,
            } satisfies ProxyGrant;
          }),

        recordUsage: (costUsd: number) =>
          update((r) => ({ ...r, costUsd: r.costUsd + Math.max(0, costUsd) })).pipe(
            Effect.map((r) => r?.costUsd ?? 0),
          ),

        sweep: () =>
          Effect.gen(function* () {
            const record = yield* load;
            if (!record) return null;
            if (record.vm && RESTING.has(record.status)) yield* teardown(record.status);
            else yield* onTimer;
            const final = yield* load;
            return final && summarize(final);
          }).pipe(Effect.catchCause((cause) => Effect.logError("sweep failed", cause).pipe(Effect.as(null)))),

        alarm: () => onTimer.pipe(Effect.catchCause((cause) => Effect.logError("alarm failed", cause))),

        /** The runner's control WebSocket (`/vm/<key>/ws`, hibernatable). */
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest;
          if (request.headers["upgrade"]?.toLowerCase() !== "websocket") {
            return HttpServerResponse.text("expected websocket upgrade", { status: 426 });
          }
          const url = requestUrl(request);
          const bearer = /^Bearer\s+(.+)$/i.exec(request.headers["authorization"] ?? "")?.[1];
          const token = bearer ?? url.searchParams.get("token") ?? undefined;
          if (!(yield* verifyToken(yield* load, token))) {
            return HttpServerResponse.text("invalid session token", { status: 401 });
          }
          // One runner per session: a reconnect replaces the old socket.
          yield* closeRunner(4000, "replaced by a new connection");
          const [response] = yield* Cloudflare.upgrade({ tags: [RUNNER_TAG] });
          const now = Date.now();
          yield* update((r) => ({ ...r, lastActivityAt: now }));
          return response;
        }).pipe(Effect.orDie),

        webSocketMessage: (_socket: Cloudflare.WebSocket, message: string | ArrayBuffer) =>
          eventLock
            .withPermits(1)(onRunnerMessage(typeof message === "string" ? message : new TextDecoder().decode(message)))
            .pipe(Effect.catchCause((cause) => Effect.logError("runner event failed", cause))),

        webSocketClose: (socket: Cloudflare.WebSocket, code: number, reason: string) =>
          socket.close(code, reason).pipe(Effect.ignore),
      };
    });
  }).pipe(Effect.provide(SessionVmBindings)),
) {}
