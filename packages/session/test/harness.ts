import {
  AgentName,
  type AgentBundle,
  type AgentRegistry,
  type CredentialCooldowns,
  CredentialVault,
  EventOutbox,
  type HandoffResult,
  type Ids,
  type Integration,
  IntegrationError,
  Integrations,
  layerEventOutbox,
  layerMcpServers,
  makeIntegrations,
  McpServerName,
  type McpServerRegistry,
  type PullRequests,
  PullRequestFailed,
  PullRequests as PullRequestsTag,
  type Reporter,
  type RunnerChannel,
  type RunnerEvent,
  type SandboxLedger,
  SandboxLedger as SandboxLedgerTag,
  type SandboxProvider,
  type SessionEvent,
  type SessionEventBody,
  type SessionSlots,
  SessionSlots as SessionSlotsTag,
  type SessionStarted,
  SessionStore,
} from "@sortie/core";
import {
  layerAgentRegistryTest,
  layerCredentialCooldownsMemory,
  layerCredentialVaultMemory,
  layerIdsTest,
  layerPullRequestsMemory,
  layerRunnerChannelTest,
  layerSandboxLedgerMemory,
  layerSandboxProviderTest,
  layerSessionSlotsMemory,
  layerSessionStoreMemory,
  makeAgentBundle,
  TestRunnerChannel,
  TestSandboxes,
} from "@sortie/testing";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { SessionEngine, layerSessionEngine, type PromptResult, type StartResult } from "../src/Engine.ts";
import { RECORD, type SessionRecord } from "../src/Record.ts";
import {
  Background,
  EnvironmentCatalog,
  GitIdentities,
  ModelKeys,
  RescueLinks,
  RepositoryBranches,
  BranchLeases,
  type LeaseAcquired,
  RepositoryLookupFailed,
  SealFailed,
  SessionSecrets,
  SessionSettings,
} from "../src/services.ts";

export const environment = {
  id: "sample",
  repo: { owner: "acme", name: "app", baseBranch: "main" },
  workdir: "/home/user/workspace/app",
  setupCommands: ["bun install"],
  // The session machinery still enforces limits a deployment sets; production sets none. These are the tests' own.
  limits: { maxSessionSeconds: 4 * 60 * 60, maxBudgetUsd: 20, maxTurns: 200 },
};

export const startEvent = (overrides: Partial<SessionStarted> = {}): SessionStarted => ({
  _tag: "SessionStarted",
  source: "http",
  tenantId: "board",
  externalSessionId: "ses-1",
  requester: { id: "owner", name: "Owner", email: "owner@example.com" },
  task: { title: "Fix login", body: "Users cannot log in.", identifier: "ENG-42" },
  hints: {},
  meta: { callbackUrl: "https://board.test/cb" },
  metadata: { boardTaskId: "t1" },
  ...overrides,
});

export const KEY = "http_-board_-ses-1";

/** Scripts and records the integration and the pull requests. */
export class World extends Context.Service<
  World,
  {
    readonly delivered: Effect.Effect<ReadonlyArray<SessionEvent>>;
    readonly setDeliver: (f: (event: SessionEvent) => Effect.Effect<void, IntegrationError>) => Effect.Effect<void>;
    readonly failPulls: (...errors: ReadonlyArray<PullRequestFailed>) => Effect.Effect<void>;
    readonly pulls: Effect.Effect<number>;
  }
>()("test/World") {}

const unusedReporter: Reporter = {
  thought: () => Effect.void,
  action: () => Effect.void,
  response: () => Effect.void,
  error: () => Effect.void,
  requestAuth: () => Effect.void,
  addLink: () => Effect.void,
};

const layerWorld: Layer.Layer<World | Integrations | PullRequests> = Layer.effectContext(
  Effect.gen(function* () {
    const delivered = yield* Ref.make<ReadonlyArray<SessionEvent>>([]);
    const behaviour = yield* Ref.make<(event: SessionEvent) => Effect.Effect<void, IntegrationError>>(() => Effect.void);
    const failures = yield* Ref.make<ReadonlyArray<PullRequestFailed>>([]);
    const calls = yield* Ref.make(0);
    const inner = Context.get(yield* Layer.build(layerPullRequestsMemory), PullRequestsTag);
    const integration: Integration = {
      id: "http",
      decode: () => Effect.succeed([]),
      acknowledge: () => Effect.void,
      reporter: () => unusedReporter,
      deliver: (event) =>
        Ref.get(behaviour).pipe(
          Effect.flatMap((f) => f(event)),
          Effect.andThen(Ref.update(delivered, (all) => [...all, event])),
        ),
    };
    return Context.make(World, {
      delivered: Ref.get(delivered),
      setDeliver: (f) => Ref.set(behaviour, f),
      failPulls: (...errors) => Ref.update(failures, (all) => [...all, ...errors]),
      pulls: Ref.get(calls),
    }).pipe(
      Context.add(Integrations, makeIntegrations([integration])),
      Context.add(PullRequestsTag, {
        ensure: (options) =>
          Effect.gen(function* () {
            yield* Ref.update(calls, (n) => n + 1);
            const failure = yield* Ref.modify(failures, (all) => [all[0], all.slice(1)]);
            return yield* failure === undefined ? inner.ensure(options) : Effect.fail(failure);
          }),
      }),
    );
  }),
).pipe((layer) => Layer.provide(layer, Layer.empty));

/** The branch write leases, as the control plane keeps them (per repository branch). */
export class TestLeases extends Context.Service<
  TestLeases,
  {
    readonly all: Effect.Effect<ReadonlyMap<string, { readonly holder: string; readonly generation: number; readonly released: boolean }>>;
    /** Another session takes the branch (or gives it back). */
    readonly set: (branch: string, lease: { readonly holder: string; readonly generation: number; readonly released: boolean } | undefined) => Effect.Effect<void>;
  }
>()("test/TestLeases") {}

const layerLeases: Layer.Layer<BranchLeases | TestLeases> = Layer.effectContext(
  Effect.gen(function* () {
    const leases = yield* Ref.make(new Map<string, { holder: string; generation: number; released: boolean }>());
    const holds = (branch: string, holder: string, generation: number) =>
      Ref.get(leases).pipe(Effect.map((all) => {
        const lease = all.get(branch);
        return lease !== undefined && !lease.released && lease.holder === holder && lease.generation === generation;
      }));
    return Context.make(TestLeases, {
      all: Ref.get(leases),
      set: (branch, lease) => Ref.update(leases, (all) => {
        const next = new Map(all);
        if (lease === undefined) next.delete(branch); else next.set(branch, lease);
        return next;
      }),
    }).pipe(Context.add(BranchLeases, {
      acquire: ({ branch, holder }) =>
        Ref.modify(leases, (all): readonly [LeaseAcquired, Map<string, { holder: string; generation: number; released: boolean }>] => {
          const lease = all.get(branch);
          if (lease !== undefined && !lease.released) {
            return lease.holder === holder ? [{ _tag: "Acquired", generation: lease.generation }, all] : [{ _tag: "Busy" }, all];
          }
          const generation = (lease?.generation ?? 0) + 1;
          return [{ _tag: "Acquired", generation }, new Map(all).set(branch, { holder, generation, released: false })];
        }),
      release: ({ branch, holder, generation }) =>
        Ref.update(leases, (all) => {
          const lease = all.get(branch);
          return lease?.holder === holder && lease.generation === generation ? new Map(all).set(branch, { ...lease, released: true }) : all;
        }),
      holds: ({ branch, holder, generation }) => holds(branch, holder, generation),
    }));
  }),
);

const layerPlatform = (options: Options) => Layer.mergeAll(
  layerLeases,
  Layer.succeed(RepositoryBranches, { defaultBranch: (repo) => options.defaultBranch?.(repo) ?? Effect.succeed("main") }),
  Layer.succeed(EnvironmentCatalog, { get: (id) => (id === "sample" ? environment : undefined) }),
  Layer.succeed(SessionSettings, { vmOrigin: Option.some("https://vm.test"), maxSessionSeconds: Option.none(), agentSourceRepository: Option.fromNullishOr(options.agentSourceRepository) }),
  Layer.succeed(GitIdentities, {
    resolve: () => Effect.succeed({ authorName: "Bot", authorEmail: "bot@example.com", coAuthors: [] }),
  }),
  Layer.succeed(ModelKeys, {
    available: () => Effect.succeed(false),
    settingsUrl: () => Effect.succeed("https://sortie.test/settings"),
  }),
  Layer.succeed(SessionSecrets, {
    seal: (text) => Effect.succeed(`sealed:${Redacted.value(text)}`),
    open: (sealed) =>
      sealed.startsWith("sealed:") ? Effect.succeed(Redacted.make(sealed.slice(7))) : Effect.fail(new SealFailed()),
  }),
  Layer.succeed(RescueLinks, { sign: (key) => Effect.succeed(`https://sortie.test/rescue?key=${key}`) }),
  // Nothing runs in the background: every effect must be reachable from the alarm alone.
  Layer.succeed(Background, { run: () => Effect.void }),
);

export type Infra =
  | SessionStore
  | SandboxProvider
  | TestSandboxes
  | RunnerChannel
  | TestRunnerChannel
  | SandboxLedger
  | SessionSlots
  | CredentialVault
  | CredentialCooldowns
  | AgentRegistry
  | Ids
  | Integrations
  | PullRequests
  | World
  | EnvironmentCatalog
  | SessionSettings
  | GitIdentities
  | RepositoryBranches
  | BranchLeases
  | TestLeases
  | ModelKeys
  | SessionSecrets
  | RescueLinks
  | Background
  | McpServerRegistry;

export interface Options {
  readonly defaultBranch?: (repo: { readonly owner: string; readonly name: string }) => Effect.Effect<string, RepositoryLookupFailed>;
  readonly agents?: readonly [AgentBundle, ...ReadonlyArray<AgentBundle>];
  readonly slots?: number;
  readonly agentSourceRepository?: string;
  readonly token?: boolean;
  /** A new engine over the same storage for every call: nothing may live in memory. */
  readonly restart?: boolean;
}

export const defaultAgents = [
  makeAgentBundle({ handoffs: [AgentName.make("reviewer")] }),
  makeAgentBundle({ name: AgentName.make("reviewer"), git: { push: false, openPullRequest: false } }),
] as const;

const layerInfra = (options: Options) =>
  Layer.mergeAll(
    layerSessionStoreMemory,
    layerSandboxProviderTest,
    layerRunnerChannelTest,
    layerSandboxLedgerMemory,
    layerSessionSlotsMemory(options.slots),
    layerCredentialVaultMemory(
      options.token === false ? {} : { bootstrapClaudeToken: Option.some(Redacted.make("claude-token")) },
    ),
    layerCredentialCooldownsMemory,
    layerAgentRegistryTest(options.agents ?? defaultAgents),
    layerIdsTest,
    layerWorld,
    layerPlatform(options),
    layerMcpServers([
      { name: McpServerName.make("board"), description: "Board.", auth: { _tag: "Session" }, denyTools: [] },
      { name: McpServerName.make("wiki"), description: "Wiki.", auth: { _tag: "None" }, url: "https://wiki.test/mcp", denyTools: [] },
    ]),
  );

export interface Session {
  readonly call: <A, E>(f: (engine: SessionEngine["Service"]) => Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly start: (event?: SessionStarted) => Effect.Effect<StartResult>;
  readonly say: (body: string, options?: { readonly messageId?: string; readonly agent?: string; readonly at?: number }) => Effect.Effect<PromptResult>;
  readonly stop: Effect.Effect<void>;
  /** Run the alarm until nothing is due now. */
  readonly settle: Effect.Effect<void>;
  /** Let time pass, running every alarm on the way. */
  readonly pass: (ms: number) => Effect.Effect<void>;
  /** One sequenced runner event. */
  readonly runner: (...events: ReadonlyArray<RunnerEvent>) => Effect.Effect<void>;
  /** One raw frame. */
  readonly raw: (frame: object) => Effect.Effect<void>;
  readonly record: Effect.Effect<SessionRecord>;
  readonly bodies: Effect.Effect<ReadonlyArray<SessionEventBody>>;
  readonly tags: Effect.Effect<ReadonlyArray<string>>;
  readonly handoff: Effect.Effect<HandoffResult | null>;
  /** Start and bring the runner up. */
  readonly running: Effect.Effect<void>;
  /** Heartbeat every 20 s for a while. */
  readonly alive: (ms: number) => Effect.Effect<void>;
}

const die = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.orDie(effect);

const makeSession = (options: Options): Effect.Effect<Session, never, Infra> =>
  Effect.gen(function* () {
    const infra = yield* Effect.context<Infra>();
    const store = yield* SessionStore;
    const build = SessionEngine.pipe(
      Effect.provide(layerSessionEngine.pipe(Layer.provide(layerEventOutbox), Layer.provide(Layer.succeedContext(infra)))),
    );
    const kept = yield* build;
    const call: Session["call"] = (f) => (options.restart ? build : Effect.succeed(kept)).pipe(Effect.flatMap(f));
    const due = die(store.getAlarm);
    const settle: Effect.Effect<void> = Effect.gen(function* () {
      for (let i = 0; i < 100; i++) {
        const at = yield* due;
        if (Option.isNone(at) || at.value > (yield* Clock.currentTimeMillis)) return;
        yield* call((engine) => engine.alarm);
      }
      throw new Error("the alarm is in a hot loop");
    });
    const pass = (ms: number) =>
      Effect.gen(function* () {
        const until = (yield* Clock.currentTimeMillis) + ms;
        for (let i = 0; i < 5000; i++) {
          yield* settle;
          const now = yield* Clock.currentTimeMillis;
          const at = yield* due;
          if (Option.isNone(at) || at.value >= until) {
            yield* TestClock.adjust(until - now);
            return yield* settle;
          }
          yield* TestClock.adjust(at.value - now);
        }
        throw new Error("time does not pass");
      });
    const seq = yield* Ref.make(0);
    const raw = (frame: object) => die(call((engine) => engine.frame(JSON.stringify(frame))));
    const runner = (...events: ReadonlyArray<RunnerEvent>) =>
      Effect.forEach(
        events,
        (event) =>
          Ref.updateAndGet(seq, (n) => n + 1).pipe(
            Effect.flatMap((n) => raw({ ...event, seq: n })),
            Effect.andThen(settle),
          ),
        { discard: true },
      );
    const record = die(store.get(RECORD)).pipe(Effect.map(Option.getOrThrow));
    const bodies = die(call((engine) => engine.events(0, 200))).pipe(Effect.map((page) => (page?.events ?? []).map((event) => event.body)));
    const start: Session["start"] = (event = startEvent()) =>
      die(call((engine) => engine.start(event, "https://sortie.test"))).pipe(Effect.tap(() => settle));
    return {
      call,
      start,
      say: (body, extra = {}) =>
        die(
          call((engine) =>
            engine.prompt({
              _tag: "UserPrompted",
              source: "http",
              tenantId: "board",
              externalSessionId: "ses-1",
              author: { id: "owner" },
              body,
              ...extra,
            }),
          ),
        ).pipe(Effect.tap(() => settle)),
      stop: die(call((engine) => engine.stop)).pipe(Effect.andThen(settle)),
      settle,
      pass,
      runner,
      raw,
      record,
      bodies,
      tags: bodies.pipe(Effect.map((all) => all.map((body) => body._tag))),
      handoff: record.pipe(Effect.map((r) => r.handoff)),
      running: Effect.gen(function* () {
        yield* Ref.set(seq, 0);
        yield* settle;
        const channel = Context.get(infra, TestRunnerChannel);
        yield* channel.setConnected(true);
        yield* die(call((engine) => engine.connected));
        yield* runner({ _tag: "Hello", runnerVersion: "t" });
      }),
      alive: (ms) =>
        Effect.gen(function* () {
          for (let left = ms; left > 0; left -= 20_000) {
            yield* pass(Math.min(left, 20_000));
            yield* raw({ _tag: "Heartbeat" });
            yield* settle;
          }
        }),
    };
  });

export const scenario = <A, E>(
  f: (session: Session) => Effect.Effect<A, E, Infra>,
  options: Options = {},
): Promise<A> =>
  Effect.runPromise(
    makeSession(options).pipe(
      Effect.flatMap(f),
      Effect.provide(layerInfra(options)),
      Effect.provide(TestClock.layer()),
    ),
  );

/** The scenario, and the same with a restart between every two calls. */
export const both = (
  f: (session: Session) => Effect.Effect<unknown, unknown, Infra>,
  options: Options = {},
): Promise<void> =>
  scenario(f, { ...options, restart: false }).then(() => scenario(f, { ...options, restart: true })).then(() => undefined);

export const pushed = (overrides: Partial<Extract<RunnerEvent, { _tag: "Pushed" }>> = {}): RunnerEvent => ({
  _tag: "Pushed",
  branch: "agent/eng-42",
  headSha: "a".repeat(40),
  commits: 2,
  dirty: false,
  ...overrides,
});

export const turn = (overrides: Partial<Extract<RunnerEvent, { _tag: "TurnCompleted" }>> = {}): RunnerEvent => ({
  _tag: "TurnCompleted",
  text: "Done.",
  isError: false,
  costUsd: 1,
  numTurns: 3,
  ...overrides,
});

export const rejected: RunnerEvent = {
  _tag: "PushFailed",
  branch: "agent/eng-42",
  reason: "rejected",
  message: "policy",
  attempt: 1,
  final: true,
};

export const rescued: RunnerEvent = {
  _tag: "RescueUploaded",
  kind: "git-bundle",
  key: `rescue/${KEY}/abc.bundle`,
  bytes: 10,
  headSha: "b".repeat(40),
};

export {
  CredentialVault,
  EventOutbox,
  IntegrationError,
  PullRequestFailed,
  SandboxLedgerTag as SandboxLedger,
  SessionSlotsTag as SessionSlots,
  SessionStore,
  TestRunnerChannel,
  TestSandboxes,
};
