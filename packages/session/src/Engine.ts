/**
 * The session engine: commits `Machine` transitions to the `SessionStore` and
 * performs the effects the record owes.
 *
 * Requests and runner frames only commit (short, under the lock). Everything
 * slow happens in three single-flight lanes driven by the alarm (and, sooner,
 * in the background of the request): the sandbox, the pull request, and the
 * delivery of events. No lane holds the lock while it waits, so nothing an
 * integration or provider does can delay a runner's acknowledgement.
 */
import {
  AgentName,
  AgentRegistry,
  type AgentBundle,
  CredentialCooldowns,
  CredentialVault,
  Crypto,
  DurableStore,
  EventOutbox,
  FrameMetaJson,
  HandoffResult,
  Ids,
  type InboundEvent,
  Integrations,
  type IntegrationError,
  isRetryableSandboxError,
  PullRequests,
  reportEvent,
  type Reporter,
  RepoRef,
  RunnerChannel,
  RunnerEventJson,
  type SandboxId,
  SandboxLedger,
  SandboxProvider,
  SandboxUnavailable,
  SessionErrorInfo,
  type SessionErrorCode,
  type SessionEvent,
  type SessionMcpCredential,
  sessionKey,
  SessionKey,
  SessionOutcome,
  SessionSlots,
  type SessionStarted,
  SessionStore,
  PullRequestRef,
  SessionCost,
} from "@sortie/core";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { autoStopSeconds, backoff, effectiveLimits, Timing } from "./Limits.ts";
import * as Machine from "./Machine.ts";
import {
  branchName,
  buildStartRequest,
  followUpText,
  isBranchName,
  normalizeRepository,
  pullRequestBody,
  pullRequestTitle,
} from "./Prompt.ts";
import {
  DIGESTS,
  INPUT,
  LIVE,
  RECORD,
  type SessionInput,
  type SessionRecord,
  type SessionState,
  SessionStatus,
  TERMINAL,
  TOKEN,
} from "./Record.ts";
import {
  type Actor,
  Background,
  EnvironmentCatalog,
  GitIdentities,
  ModelKeys,
  RescueLinks,
  type SessionEnvironment,
  SessionSecrets,
  SessionSettings,
} from "./services.ts";

// ── the public shape ───────────────────────────────────────────────────────

/** What anyone may know of a session: no secrets, plain data. */
export const SessionView = Schema.Struct({
  sessionKey: SessionKey,
  externalSessionId: Schema.String,
  agent: AgentName,
  status: SessionStatus,
  repo: RepoRef,
  branch: Schema.String,
  pullRequest: Schema.NullOr(PullRequestRef),
  cost: SessionCost,
  createdAt: Schema.Int,
  startedAt: Schema.NullOr(Schema.Int),
  updatedAt: Schema.Int,
  lastEventSeq: Schema.Int,
  /** The last result; `null` while the session is open. */
  handoff: Schema.NullOr(HandoffResult),
  outcome: Schema.NullOr(SessionOutcome),
  error: Schema.NullOr(SessionErrorInfo),
  sandboxId: Schema.NullOr(Schema.String),
  /** Every VM the session had is verified deleted. */
  vmDeleted: Schema.Boolean,
  /** The VM waits for a follow-up. */
  lingering: Schema.Boolean,
  metadata: Schema.Record(Schema.String, Schema.String),
  /** The integration's own, for the integration alone. */
  meta: Schema.Record(Schema.String, Schema.String),
  /** Events the receiver never took. */
  undelivered: Schema.Int,
  /** The receiver wants nothing more. */
  receiverGone: Schema.Boolean,
});
export type SessionView = typeof SessionView.Type;

/** What the proxies learn about a session from its bearer. */
export interface SessionGrant {
  readonly sessionKey: SessionKey;
  readonly source: string;
  readonly tenantId: string;
  readonly requesterId: string;
  readonly agent: string;
  readonly repo: { readonly owner: string; readonly name: string };
  readonly branch: string;
  readonly push: boolean;
  readonly costUsd: number;
  readonly maxBudgetUsd: number;
  /** MCP servers of the agent, with its own narrowing. */
  readonly mcp: SessionRecord["mcp"];
  readonly depth: number;
}

/** Per-session MCP credentials by server name. */
export type SessionCredentials = Readonly<Record<string, SessionMcpCredential>>;

export type StartResult =
  | { readonly _tag: "Accepted"; readonly replayed: boolean; readonly session: SessionView }
  /** Nothing was created. */
  | { readonly _tag: "Rejected"; readonly code: SessionErrorCode; readonly message: string };

export type PromptResult =
  | { readonly _tag: "Accepted"; readonly replayed: boolean; readonly session: SessionView }
  /** Told to the requester as a warning, too. */
  | { readonly _tag: "Rejected"; readonly reason: "handoff_not_allowed" | "unknown_agent"; readonly message: string }
  | { readonly _tag: "UnknownSession" };

export interface EventPage {
  readonly events: ReadonlyArray<SessionEvent>;
  /** Oldest event still kept. */
  readonly firstSeq: number;
  readonly lastSeq: number;
}

export type UserPrompted = Extract<InboundEvent, { _tag: "UserPrompted" }>;

type StoreError = DurableStore.StoreError;
type Op<A> = Effect.Effect<A, StoreError>;

export class SessionEngine extends Context.Service<
  SessionEngine,
  {
    readonly start: (event: SessionStarted, origin: string) => Op<StartResult>;
    /** `credentials` replace the session's: those of an earlier run were deleted at its end. */
    readonly prompt: (event: UserPrompted, credentials?: SessionCredentials) => Op<PromptResult>;
    readonly stop: Op<SessionView | null>;
    /** A credential was added: try again if that is what the session lacked. */
    readonly resume: Op<SessionView | null>;
    readonly view: Op<SessionView | null>;
    /** Events with `seq > after`, oldest first; `null`: no such session. */
    readonly events: (after: number, limit: number) => Op<EventPage | null>;
    readonly authorize: (token: string) => Op<SessionGrant | null>;
    /** Record tool calls the MCP proxy decided on. */
    readonly audit: (calls: ReadonlyArray<Machine.McpCall>) => Op<void>;
    /** The runner's socket is open: resend what it has not acknowledged. */
    readonly connected: Op<void>;
    /** One text frame. Fails only when it could not be persisted; then it is not acknowledged. */
    readonly frame: (text: string) => Op<void>;
    /** Fire timers, perform owed effects, deliver events, and re-arm. Never fails. */
    readonly alarm: Effect.Effect<void>;
  }
>()("@sortie/session/SessionEngine") {}

// ── the engine ─────────────────────────────────────────────────────────────

const PROVIDER_TIMEOUT = "60 seconds";
const PULL_TIMEOUT = "20 seconds";
export const DELIVERY_TIMEOUT = "10 seconds";
/** Steps of one lane per pass; the alarm continues where it stopped. */
const MAX_STEPS = 200;
export const MAX_EVENTS_PAGE = 200;

const decodeFrame = Schema.decodeUnknownOption(RunnerEventJson);
const decodeMeta = Schema.decodeUnknownOption(FrameMetaJson);

const reject = (code: SessionErrorCode, message: string): StartResult => ({ _tag: "Rejected", code, message });

/** The repository a session works in, or why it may not. */
export const resolveRepository = (
  bundle: AgentBundle,
  environment: SessionEnvironment,
  hints: SessionStarted["hints"],
): RepoRef | { readonly refused: string } => {
  const own = `${environment.repo.owner}/${environment.repo.name}`.toLowerCase();
  const baseBranch = hints.baseBranch ?? environment.repo.baseBranch;
  if (!isBranchName(baseBranch)) return { refused: `"${baseBranch}" is not a branch name.` };
  const asked = hints.repository === undefined ? own : normalizeRepository(hints.repository);
  if (asked === own) return { ...environment.repo, baseBranch };
  const allowed = bundle.spec.repositories.find((repository) => repository.toLowerCase() === asked);
  const [owner, name] = allowed?.split("/") ?? [];
  return owner !== undefined && name !== undefined
    ? { owner, name, baseBranch }
    : { refused: `Agent "${bundle.spec.name}" may not work in "${hints.repository}".` };
};

/** A repository other than the environment's is never checked out over the baked one. */
const workdirOf = (environment: SessionEnvironment, repo: RepoRef): string =>
  repo.owner === environment.repo.owner && repo.name === environment.repo.name
    ? environment.workdir
    : `${environment.workdir.replace(/\/[^/]*$/, "")}/${repo.owner}-${repo.name}`;

const make = Effect.gen(function* () {
  const store = yield* SessionStore;
  const outbox = yield* EventOutbox;
  const channel = yield* RunnerChannel;
  const provider = yield* SandboxProvider;
  const ledger = yield* SandboxLedger;
  const slots = yield* SessionSlots;
  const vault = yield* CredentialVault;
  const cooldowns = yield* CredentialCooldowns;
  const agents = yield* AgentRegistry;
  const pulls = yield* PullRequests;
  const ids = yield* Ids;
  const integrations = yield* Integrations;
  const environments = yield* EnvironmentCatalog;
  const identities = yield* GitIdentities;
  const modelKeys = yield* ModelKeys;
  const secrets = yield* SessionSecrets;
  const links = yield* RescueLinks;
  const settings = yield* SessionSettings;
  const background = yield* Background;

  const lock = yield* Semaphore.make(1);
  /** Deleting the session's credentials never overtakes a message that brings new ones. */
  const credentialLock = yield* Semaphore.make(1);
  const lanes = {
    sandbox: yield* Semaphore.make(1),
    pull: yield* Semaphore.make(1),
    delivery: yield* Semaphore.make(1),
  };

  // ── committing ──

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

  type Next = { readonly state: SessionState; readonly writes?: ReadonlyArray<DurableStore.StoreWrite> };

  /** One transition, committed atomically; its events, commands and alarm follow. */
  const commit = (f: (state: SessionState, now: number) => SessionState | Next) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const before = yield* load;
          if (before === null) return null;
          const now = yield* Clock.currentTimeMillis;
          yield* flush(before.record);
          const result = f({ ...before, record: Machine.flushed(before).record }, now);
          const { state: changed, writes = [] }: Next = "state" in result ? result : { state: result };
          const after = Machine.touched(changed, now);
          const ended = before.record.tokenHash !== null && after.record.tokenHash === null;
          yield* store.write([
            DurableStore.put(RECORD, after.record),
            ...(after.digests === before.digests ? [] : [DurableStore.put(DIGESTS, after.digests)]),
            ...(ended ? [DurableStore.remove(TOKEN)] : []),
            ...writes,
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
      .pipe(Effect.tap((after) => (after === null ? Effect.void : kick(after.record))));

  const kick = (record: SessionRecord): Op<void> =>
    Effect.gen(function* () {
      const at = yield* dueAt(record);
      if (at !== null && at <= (yield* Clock.currentTimeMillis)) yield* background.run(Effect.asVoid(drive(false)));
    });

  const withRescueLink = (handoff: HandoffResult, origin: string): Effect.Effect<HandoffResult> =>
    handoff.rescue === null
      ? Effect.succeed(handoff)
      : Effect.map(links.sign(handoff.rescue.key, origin), (url) => ({
          ...handoff,
          rescue: handoff.rescue === null ? null : { ...handoff.rescue, url },
        }));

  const withRescueLinks = (event: SessionEvent, origin: string): Effect.Effect<SessionEvent> => {
    const { body } = event;
    return "handoff" in body
      ? Effect.map(withRescueLink(body.handoff, origin), (handoff) => ({ ...event, body: { ...body, handoff } }))
      : Effect.succeed(event);
  };

  const viewOf = ({ record }: SessionState): Op<SessionView> =>
    Effect.gen(function* () {
      const delivery = yield* outbox.state;
      const handoff = record.handoff === null ? null : yield* withRescueLink(record.handoff, record.origin);
      return {
        sessionKey: record.key,
        externalSessionId: record.externalSessionId,
        agent: record.agent,
        status: record.status,
        repo: record.repo,
        branch: record.branch,
        pullRequest: record.pullRequest,
        cost: { usd: record.costUsd, turns: record.turns, estimated: record.auth === "subscription" },
        createdAt: record.createdAt,
        startedAt: record.startedAt,
        updatedAt: record.updatedAt,
        lastEventSeq: record.eventSeq,
        handoff,
        outcome: handoff?.outcome ?? null,
        error: record.error,
        sandboxId: record.vm?.sandboxId ?? null,
        vmDeleted: record.vm === null && record.deletions.length === 0,
        lingering: record.status === "running" && record.openPrompts.length === 0,
        metadata: record.metadata,
        meta: record.meta,
        undelivered: delivery.abandoned,
        receiverGone: delivery.closed,
      };
    });

  const viewOrNull = (state: SessionState | null) => (state === null ? Effect.succeed(null) : viewOf(state));

  // ── sandbox lane ──

  const bounded = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
    Effect.timeoutOrElse(effect, {
      duration: PROVIDER_TIMEOUT,
      orElse: () => Effect.fail(new SandboxUnavailable({ operation, message: "timed out" })),
    });

  const actorOf = (record: SessionRecord, input: SessionInput): Actor => ({
    source: record.source,
    tenantId: record.tenantId,
    requester: input.requester,
  });

  const inputOf = store.get(INPUT);

  type Credential =
    | { readonly _tag: "Ready"; readonly oauth: Redacted.Redacted<string> | null; readonly expiresAt: number | null }
    | { readonly _tag: "Missing"; readonly code: SessionErrorCode; readonly message: string };

  const credentialFor = (auth: AgentBundle["spec"]["auth"], actor: Actor): Op<Credential> =>
    auth === "api_key"
      ? Effect.map(modelKeys.available(actor), (available): Credential =>
          available
            ? { _tag: "Ready", oauth: null, expiresAt: null }
            : { _tag: "Missing", code: "needs_credentials", message: "No Anthropic API key is configured." },
        )
      : vault.claudeToken.pipe(
          Effect.map((token): Credential => ({ _tag: "Ready", oauth: token.token, expiresAt: token.expiresAt })),
          Effect.catchTags({
            MissingCredential: () =>
              Effect.succeed<Credential>({
                _tag: "Missing",
                code: "needs_credentials",
                message: "No Claude subscription token is stored. Add one on the admin page.",
              }),
            CredentialUnreadable: () =>
              Effect.succeed<Credential>({
                _tag: "Missing",
                code: "needs_credentials",
                message: "The stored Claude token cannot be read (the encryption key changed). Add it again.",
              }),
            CredentialExpired: () =>
              Effect.succeed<Credential>({
                _tag: "Missing",
                code: "claude_auth_expired",
                message: "The Claude subscription token expired. Add a new one on the admin page.",
              }),
          }),
        );

  const admit = (record: SessionRecord) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const input = yield* inputOf;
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

      const credential = yield* credentialFor(bundle.value.spec.auth, actor);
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
        return { state: Machine.admit(warned, hash, at), writes: [DurableStore.put(TOKEN, sealed)] };
      });
    });

  const createVm = (record: SessionRecord) =>
    bounded(
      "create",
      provider.create({
        idempotencyKey: `${record.key}:${record.provisions}`,
        sessionKey: record.key,
        environmentId: record.environment,
        autoStopSeconds: autoStopSeconds(record.limits),
      }),
    ).pipe(
      Effect.matchEffect({
        onSuccess: (sandbox) => commit((s, now) => Machine.created(s, record.provisions, sandbox.sandboxId, now)),
        onFailure: (error) =>
          commit((s, now) => {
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
      const input = yield* inputOf;
      if (frozen === null || frozen.record.status !== "provisioning" || Option.isNone(input)) return null;
      const { record } = frozen;
      const environment = environments.get(record.environment);
      const bundle = yield* agents.get(record.agent).pipe(Effect.option);
      const sealed = yield* store.get(TOKEN);
      const token = Option.isNone(sealed) ? Option.none() : yield* secrets.open(sealed.value).pipe(Effect.option);
      if (environment === undefined || Option.isNone(bundle) || Option.isNone(token)) {
        return yield* commit((s, now) => Machine.fail(s, "internal", "The session cannot be started again.", now));
      }
      const actor = actorOf(record, input.value);
      const credential = yield* credentialFor(record.auth, actor);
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

  const probe = (sandboxId: SandboxId) =>
    bounded("get", provider.get(sandboxId)).pipe(
      Effect.matchEffect({
        onSuccess: (sandbox) =>
          commit((s, now) =>
            sandbox.state === "gone" || sandbox.state === "failed"
              ? Machine.vmGone(s, sandboxId, sandbox.reason, now)
              : Machine.stillSilent(s, now),
          ),
        onFailure: (error) =>
          commit((s, now) =>
            error._tag === "SandboxNotFound" ? Machine.vmGone(s, sandboxId, "deleted", now) : Machine.stillSilent(s, now),
          ),
      }),
    );

  const terminate = (key: SessionKey, sandboxId: SandboxId) =>
    bounded("terminate", provider.terminate(sandboxId)).pipe(
      Effect.tap((deletion) => ledger.deleting(key, deletion)),
      Effect.matchEffect({
        onSuccess: (deletion) => commit((s, now) => Machine.deletionAccepted(s, deletion, now)),
        onFailure: (error) =>
          Effect.logWarning(`session ${key}: deleting ${sandboxId} failed: ${error.message}`).pipe(
            Effect.andThen(commit((s, now) => Machine.deletionRetry(s, sandboxId, now))),
          ),
      }),
    );

  const verify = (deletion: Extract<Machine.Work, { kind: "verify" }>["deletion"]) =>
    Effect.gen(function* () {
      const { sandboxId } = deletion;
      const again = commit((s, now) => Machine.deletionRetry(s, sandboxId, now));
      const status = yield* bounded("deletionStatus", provider.deletionStatus(deletion)).pipe(
        Effect.orElseSucceed(() => "pending" as const),
      );
      if (status !== "completed") return yield* again;
      // "Completed" is believed only once the sandbox itself is gone.
      const left = yield* bounded("get", provider.get(sandboxId)).pipe(
        Effect.as("there" as const),
        Effect.catchTags({
          SandboxNotFound: () => Effect.succeed("gone" as const),
          SandboxUnavailable: () => Effect.succeed("unknown" as const),
        }),
      );
      if (left === "unknown") return yield* again;
      if (left === "there") return yield* commit((s, now) => Machine.deletionReopened(s, sandboxId, now));
      const confirmed = yield* ledger.confirmed(sandboxId).pipe(Effect.result);
      return yield* confirmed._tag === "Failure" ? again : commit((s) => Machine.deletionVerified(s, sandboxId));
    });

  const cleanup = (effect: Effect.Effect<void, StoreError>, done: (state: SessionState) => SessionState) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(new DurableStore.StoreError({ operation: "cleanup", key: "", message: "timed out" })),
      }),
      Effect.matchEffect({
        onSuccess: () => commit(done),
        onFailure: () => commit(Machine.cleanupRetry),
      }),
    );

  const perform = (record: SessionRecord, work: Machine.Work): Effect.Effect<unknown, StoreError> => {
    switch (work.kind) {
      case "cooldown":
        return record.cooldownDue === null
          ? Effect.void
          : cleanup(
              cooldowns.extend(Machine.credentialOf(record), record.cooldownDue),
              Machine.cooldownRecorded,
            );
      case "admit":
        return admit(record).pipe(
          Effect.catchTag("StoreError", (error) =>
            Effect.logWarning(`session ${record.key}: admission failed`, error).pipe(
              Effect.andThen(commit((s, now) => Machine.postpone(s, now + Timing.storeRetryMs))),
            ),
          ),
        );
      case "create":
        return createVm(record);
      case "register":
        return registerVm(record);
      case "await":
        return record.vm === null ? Effect.void : awaitVm(record.vm.sandboxId);
      case "start":
        return record.vm === null
          ? Effect.void
          : startRunner(record.vm.sandboxId).pipe(
              Effect.catchTag("StoreError", () =>
                commit((s, now) => Machine.provisionRetry(s, Timing.pollMs, null, now)),
              ),
            );
      case "probe":
        return probe(work.sandboxId);
      case "terminate":
        return terminate(record.key, work.sandboxId);
      case "verify":
        return verify(work.deletion);
      case "release-slot":
        return cleanup(slots.release(record.key), (s) =>
          // Revived meanwhile: admission acquires it again, so nothing is lost.
          Machine.slotHeld(s, false),
        );
      case "remove-credentials":
        return credentialLock.withPermits(1)(
          Effect.gen(function* () {
            const state = yield* load;
            // A message came meanwhile: the credentials may be its own.
            if (state === null || !TERMINAL.has(state.record.status)) return null;
            return yield* cleanup(vault.removeSession(record.key), Machine.credentialsRemoved);
          }),
        );
      case "forget":
        return Effect.gen(function* () {
          yield* Effect.logInfo(`session ${record.key}: forgotten`);
          yield* lock.withPermits(1)(Effect.andThen(store.removeAll, store.setAlarm(null)));
        });
    }
  };

  const sandboxLane = Effect.gen(function* () {
    for (let step = 0; step < MAX_STEPS; step++) {
      const state = yield* commitIf((s, now) => Machine.advance(s, now));
      if (state === null) return;
      const now = yield* Clock.currentTimeMillis;
      const work = Machine.owedWork(state.record).find((candidate) => candidate.at <= now);
      if (work === undefined) return;
      yield* perform(state.record, work);
    }
  });

  /** Commit only when the transition changed anything. */
  const commitIf = (f: (state: SessionState, now: number) => SessionState) =>
    Effect.gen(function* () {
      const state = yield* load;
      if (state === null) return null;
      const now = yield* Clock.currentTimeMillis;
      return f(state, now) === state ? state : yield* commit(f);
    });

  // ── pull request lane ──

  const pullLane = Effect.gen(function* () {
    const state = yield* load;
    if (state === null) return null;
    const { record } = state;
    const at = Machine.pullDueAt(record);
    if (at === null || at > (yield* Clock.currentTimeMillis)) return null;
    const input = yield* inputOf;
    if (Option.isNone(input)) return yield* commit((s, now) => Machine.pullFailed(s, "the task is missing", false, now));
    return yield* pulls
      .ensure({
        repo: record.repo,
        branch: record.branch,
        title: pullRequestTitle(input.value.task),
        body: pullRequestBody(input.value),
        draft: false,
        source: record.source,
        tenantId: record.tenantId,
        requesterId: record.requesterId,
      })
      .pipe(
        Effect.timeoutOption(PULL_TIMEOUT),
        Effect.exit,
        Effect.flatMap((exit) => {
          if (Exit.isSuccess(exit)) {
            const pull = exit.value;
            return commit((s, now) =>
              Option.isSome(pull)
                ? Machine.pullOpened(s, pull.value, now)
                : Machine.pullFailed(s, "timed out", true, now),
            );
          }
          const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          return commit((s, now) =>
            Machine.pullFailed(s, failure?.message ?? "unexpected error", failure?.retryable ?? true, now),
          );
        }),
      );
  });

  // ── delivery lane ──

  /** Run `effect` apart from this fiber, so even an uninterruptible hang cannot hold the lane. */
  const apart = (effect: Effect.Effect<void, IntegrationError>) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkDetach(effect);
      const exit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption(DELIVERY_TIMEOUT));
      if (Option.isNone(exit)) yield* Effect.forkDetach(Fiber.interrupt(fiber));
      return exit;
    });

  const deliver = (record: SessionRecord, event: SessionEvent): Effect.Effect<void, IntegrationError> =>
    Effect.suspend(() => {
      const integration = integrations.get(record.source);
      if (integration === undefined) return Effect.logWarning(`no integration "${record.source}" to deliver to`);
      const context = {
        source: record.source,
        tenantId: record.tenantId,
        externalSessionId: record.externalSessionId,
        meta: record.meta,
      };
      const reporter = (): Reporter => integration.reporter(context);
      return integration.deliver?.(event, context) ?? reportEvent(reporter(), event.body);
    });

  const deliveryLane = Effect.gen(function* () {
    const state = yield* load;
    if (state === null) return;
    const { record } = state;
    for (let step = 0; step < MAX_STEPS; step++) {
      const next = yield* outbox.next;
      if (Option.isNone(next)) return;
      const event = yield* withRescueLinks(next.value.event, record.origin);
      const exit = yield* apart(deliver(record, event));
      if (Option.isSome(exit) && Exit.isSuccess(exit.value)) {
        yield* outbox.delivered(event.seq);
        continue;
      }
      const cause = Option.isSome(exit) && Exit.isFailure(exit.value) ? exit.value.cause : undefined;
      const error = cause === undefined ? undefined : Option.getOrUndefined(Cause.findErrorOption(cause));
      if (error?.gone === true) {
        yield* outbox.close;
        return;
      }
      const message = cause === undefined ? "timed out" : (error?.message ?? Cause.pretty(cause).slice(0, 300));
      yield* Effect.logWarning(`session ${record.key}: event ${event.seq} not delivered: ${message}`);
      yield* outbox.failed(event.seq, {
        message,
        retryable: error?.retryable ?? true,
        ...(error?.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      });
    }
  });

  // ── driving ──

  /** Run every lane; `wait`: after one already running. True when all of them ended normally. */
  const drive = (wait: boolean): Effect.Effect<boolean> => {
    const run = (name: string, gate: Semaphore.Semaphore, lane: Effect.Effect<unknown, StoreError>) => {
      const safe = lane.pipe(
        Effect.as(true),
        Effect.catchCause((cause) => Effect.logError(`session ${name} lane failed`, cause).pipe(Effect.as(false))),
      );
      return wait
        ? gate.withPermits(1)(safe)
        : gate.withPermitsIfAvailable(1)(safe).pipe(Effect.map(Option.getOrElse(() => true)));
    };
    return Effect.all(
      [
        run("sandbox", lanes.sandbox, sandboxLane),
        run("pull request", lanes.pull, pullLane),
        run("delivery", lanes.delivery, deliveryLane),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map((results) => results.every((ok) => ok)));
  };

  const alarm = Effect.gen(function* () {
    const ok = yield* drive(true);
    const now = yield* Clock.currentTimeMillis;
    const state = yield* load;
    if (state === null) return;
    yield* flush(state.record);
    yield* arm(state.record, ok ? now : now + Timing.crashRetryMs);
  }).pipe(
    // An alarm that fails is given up by the platform after a few retries: always re-arm.
    Effect.catchCause((cause) =>
      Effect.logError("session alarm failed", cause).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.flatMap((now) => store.setAlarm(now + Timing.crashRetryMs)),
        Effect.catchCause((again) => Effect.logError("session alarm could not be re-armed", again)),
      ),
    ),
  );

  // ── requests ──

  /** A start of a session that exists: a redelivery, or a new request in the same thread. */
  const startAgain = (existing: SessionState, event: SessionStarted): Op<StartResult> =>
    Effect.gen(function* () {
      const { messageId } = event;
      const replayed = messageId === undefined || Machine.isDuplicateMessage(existing.record, messageId);
      if (!replayed) {
        // A refusal is told in the thread by the session itself.
        yield* prompt({
          _tag: "UserPrompted",
          source: event.source,
          tenantId: event.tenantId,
          externalSessionId: event.externalSessionId,
          author: event.requester,
          body: followUpText(event.task),
          messageId,
          ...(event.hints.agent === undefined ? {} : { agent: event.hints.agent }),
        });
      }
      return { _tag: "Accepted", replayed, session: yield* viewOf((yield* load) ?? existing) };
    });

  const start = (event: SessionStarted, origin: string): Op<StartResult> =>
    Effect.gen(function* () {
      const known = yield* load;
      if (known !== null) return yield* startAgain(known, event);
      const bundle = yield* agents.get(event.hints.agent ?? agents.defaultAgent).pipe(Effect.result);
      if (bundle._tag === "Failure") return reject("unknown_agent", bundle.failure.message);
      const environment = environments.get(bundle.success.spec.environment);
      if (environment === undefined) {
        return reject("internal", `Agent "${bundle.success.spec.name}" names an unknown environment.`);
      }
      const repo = resolveRepository(bundle.success, environment, event.hints);
      if ("refused" in repo) return reject("repository_not_allowed", repo.refused);
      if (repo.baseBranch === branchName(event.task, event.externalSessionId)) {
        return reject("repository_not_allowed", `"${repo.baseBranch}" is the session's own branch; it cannot be its base.`);
      }
      const created = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* load;
          if (existing !== null) return { state: existing, replayed: true };
          const now = yield* Clock.currentTimeMillis;
          const state = Machine.create(
            {
              key: sessionKey(event),
              event,
              bundle: bundle.success,
              repo,
              limits: effectiveLimits(
                bundle.success.spec.limits,
                environment.limits,
                Option.getOrUndefined(settings.maxSessionSeconds),
              ),
              origin,
            },
            now,
          );
          yield* store.write([
            DurableStore.put(RECORD, state.record),
            DurableStore.put(INPUT, { requester: event.requester, task: event.task }),
          ]);
          yield* arm(state.record);
          return { state, replayed: false };
        }),
      );
      if (created.replayed) return yield* startAgain(created.state, event);
      yield* kick(created.state.record);
      return { _tag: "Accepted", replayed: false, session: yield* viewOf(created.state) };
    });

  const prompt = (event: UserPrompted, credentials: SessionCredentials = {}): Op<PromptResult> =>
    Effect.gen(function* () {
      const current = yield* load;
      if (current === null) return { _tag: "UnknownSession" };
      const replayed = Machine.isDuplicateMessage(current.record, event.messageId);
      const handTo = event.agent === undefined || event.agent === current.record.agent ? undefined : event.agent;
      let target: AgentBundle | undefined;
      const refuse = (reason: "handoff_not_allowed" | "unknown_agent", message: string) =>
        commit((s) => Machine.refusePrompt(s, event.messageId, message)).pipe(
          Effect.as<PromptResult>({ _tag: "Rejected", reason, message }),
        );
      if (handTo !== undefined && !replayed) {
        const bundle = yield* agents.get(handTo).pipe(Effect.result);
        if (bundle._tag === "Failure") {
          return yield* refuse("unknown_agent", bundle.failure.message);
        }
        target = bundle.success;
        const { record } = current;
        const refusal = !Machine.canHandOffTo(record, handTo)
          ? `Agent "${record.agent}" may not hand off to "${handTo}".`
          : target.spec.environment !== record.environment
            ? `Agent "${handTo}" works in another environment; start a new session for it.`
            : record.status === "queued" || record.status === "provisioning"
              ? `Agent "${record.agent}" has not run yet.`
              : null;
        if (refusal !== null) return yield* refuse("handoff_not_allowed", refusal);
      }
      const name = target?.spec.name;
      const given = replayed ? [] : Object.entries(credentials);
      const take = commit((s, now) =>
        Machine.prompt(
          s,
          { text: event.body, messageId: event.messageId, handTo: name, credentials: given.length > 0 },
          now,
        ),
      );
      const after = yield* given.length === 0
        ? take
        : credentialLock.withPermits(1)(
            Effect.forEach(
              given,
              ([server, credential]) => vault.setSessionMcp(current.record.key, server, credential),
              { discard: true },
            ).pipe(Effect.andThen(take)),
          );
      return after === null
        ? { _tag: "UnknownSession" }
        : { _tag: "Accepted", replayed, session: yield* viewOf(after) };
    });

  const frame = (text: string): Op<void> =>
    Effect.gen(function* () {
      const meta = Option.getOrUndefined(decodeMeta(text));
      const event = Option.getOrUndefined(decodeFrame(text));
      if (event === undefined) {
        yield* Effect.logWarning(`ignoring malformed runner frame: ${text.slice(0, 200)}`);
        // Acknowledged all the same, or the runner would resend it forever.
        if (meta?.seq === undefined) return;
      }
      const after = yield* commit((s, now) =>
        Machine.frame(s, { event: event ?? { _tag: "Heartbeat" }, seq: meta?.seq, ack: meta?.ack }, now),
      );
      // Persisted (or no longer wanted): only now acknowledged.
      yield* channel.ack(after === null || !LIVE.has(after.record.status) ? (meta?.seq ?? 0) : after.record.runnerSeq);
    });

  return SessionEngine.of({
    start,
    prompt,
    stop: commit((s, now) => Machine.stop(s, "user", now)).pipe(Effect.flatMap(viewOrNull)),
    resume: commit(Machine.revive).pipe(Effect.flatMap(viewOrNull)),
    view: load.pipe(Effect.flatMap(viewOrNull)),
    events: (after, limit) =>
      Effect.gen(function* () {
        const state = yield* load;
        if (state === null) return null;
        const stored = yield* outbox.after(after, Math.max(1, Math.min(limit, MAX_EVENTS_PAGE)));
        const events = yield* Effect.forEach(stored, (event) => withRescueLinks(event, state.record.origin));
        const { firstSeq, lastSeq } = yield* outbox.state;
        return { events, firstSeq, lastSeq };
      }),
    authorize: (token) =>
      Effect.gen(function* () {
        const state = yield* load;
        if (state === null) return null;
        const { record } = state;
        if (record.tokenHash === null || !LIVE.has(record.status)) return null;
        if (!Crypto.timingSafeEqual(yield* Crypto.sha256Hex(token), record.tokenHash)) return null;
        return {
          sessionKey: record.key,
          source: record.source,
          tenantId: record.tenantId,
          requesterId: record.requesterId,
          agent: record.agent,
          repo: { owner: record.repo.owner, name: record.repo.name },
          branch: record.branch,
          push: record.push,
          costUsd: record.costUsd,
          maxBudgetUsd: record.limits.maxBudgetUsd,
          mcp: record.mcp,
          depth: record.depth,
        };
      }),
    audit: (calls) => Effect.asVoid(commit((s) => Machine.mcpCalled(s, calls))),
    connected: commit(Machine.connected).pipe(
      Effect.flatMap((after) =>
        after === null
          ? Effect.void
          : Effect.forEach(after.record.commands, (entry) => channel.send(entry), { discard: true }),
      ),
    ),
    frame,
    alarm,
  });
});

export const layerSessionEngine = Layer.effect(SessionEngine, make);
