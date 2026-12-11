/** Test doubles: an in-memory Board, a fake Sortie, and a disposable Postgres database per harness. */
import type { SessionView } from "@sortie/client";
import { board, type Board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { type EngineConfig, makeEngine, type SlackPost, type SlackStatus } from "../src/Engine.ts";
import { GitHubFailure, type GitHubPort, type PullRequestObservation } from "../src/GitHub.ts";
import { makeLinks } from "../src/Links.ts";
import { SortieFailure, type SortiePort } from "../src/Sortie.ts";
import { makeStore } from "../src/Store.ts";

export const databaseUrl = process.env["BOARD_TEST_DATABASE_URL"];

export const REPO = "res-fortuitae/demo";
export const SHA = "a".repeat(40);
export const OWNER = "board:client";

export const testConfig = (overrides: Partial<EngineConfig> = {}): EngineConfig => ({
  ...baseConfig,
  ...overrides,
});

const baseConfig: EngineConfig = {
  listenerSecret: Redacted.make("s".repeat(48)),
  publicUrl: "https://gateway.example.com",
  ownerActor: OWNER,
  ownerActors: new Set([OWNER]),
  defaultRepository: REPO,
  intakeChannel: "features",
  maxActiveSessions: 8,
  maxDispatchesPerDay: 100,
  handoffFenceDepth: null,
  researchHugoAgent: "hugo-research",
  researchPlannerAgent: "planner-research",
  // The review-loop tests exercise gates; production plans have none unless the lead adds reviewers.
  fixedReviewGates: true,
};

export const ALL_AGENTS = ["alex", "planner-research", "coder", "felix-review", "milo-review", "iris-review", "nora-review", "hugo-review", "hugo-research"];

interface FakeSession {
  readonly id: string;
  readonly payload: Parameters<SortiePort["create"]>[1];
  readonly key: string;
  status: SessionView["status"];
  handoff: SessionView["handoff"];
  seq: number;
  events: { seq: number; type: string; data: { handoff: SessionView["handoff"] } }[];
  messages: { text: string; messageId: string; mcp: unknown }[];
  stopped: boolean;
  /** What the session view reports, e.g. a PR the runner opened after the turn ended. */
  pullRequest: { number: number; url: string } | null;
  /** The branch the runtime writes: the requested work branch, else a new session branch. */
  branch: string;
  heartbeatAt: number | null;
  activity: { label: string; startedAt: number } | null;
  models: { requested: string | null; reported: string | null; executed: string[] } | null;
}

export const handoff = (input: {
  agent: string;
  structured?: unknown;
  headSha?: string | null;
  pushed?: boolean;
  branch?: string;
  pullRequest?: { number: number; url: string } | null;
  repo?: string;
  outcome?: string;
  summary?: string;
}): NonNullable<SessionView["handoff"]> => {
  const [owner = "", name = ""] = (input.repo ?? REPO).split("/");
  return {
    outcome: input.outcome ?? "completed", agent: input.agent, summary: input.summary ?? `${input.agent} finished`,
    repo: { owner, name, baseBranch: "main" }, branch: input.branch ?? "", headSha: input.headSha ?? null, commits: 0,
    pushed: input.pushed ?? false, pullRequest: input.pullRequest ?? null, rescue: null,
    structured: input.structured ?? null, cost: {}, ...{},
  } as unknown as NonNullable<SessionView["handoff"]>;
};

export const makeFakeSortie = () => {
  const sessions = new Map<string, FakeSession>();
  const byKey = new Map<string, string>();
  const state = { agents: [...ALL_AGENTS], createFailures: 0, createCalls: 0, capabilities: ["work_target", "models", "activity", "branch_lease", "inspect_target", "live_models", "pr_draft"] as string[],
    /** Remote heads of work branches, for the runtime's compare-and-swap check. */
    remoteHeads: new Map<string, string>(),
    /** Pull requests the runtime opened, as GitHub keeps them after the session is gone. */
    published: new Map<string, { sha: string; branch: string }>() };
  let counter = 0;
  const view = (session: FakeSession): SessionView => ({
    sessionId: session.id, agent: session.payload.agent, status: session.status, repo: null, branch: session.handoff?.branch || session.branch, pullRequest: session.pullRequest,
    cost: {}, startedAt: new Date(), updatedAt: new Date(), lastEventSeq: session.seq, callbackFailed: false,
    metadata: session.payload.metadata ?? {}, handoff: session.handoff, error: null,
    heartbeatAt: session.heartbeatAt, activity: session.activity, models: session.models,
    turnModels: (session as { turnModels?: unknown }).turnModels ?? null,
  } as unknown as SessionView);
  const missing = () => new SortieFailure({ kind: "missing", code: "session_not_found" });
  const port: { -readonly [K in keyof SortiePort]: SortiePort[K] } = {
    create: (key, payload) => Effect.suspend((): Effect.Effect<{ sessionId: string; replayed: boolean }, SortieFailure> => {
      state.createCalls++;
      if (state.createFailures > 0) {
        state.createFailures--;
        return Effect.fail(new SortieFailure({ kind: "retryable", code: "unavailable" }));
      }
      const known = byKey.get(key);
      if (known !== undefined) return Effect.succeed({ sessionId: known, replayed: true });
      const id = `ses_${++counter}`;
      const branch = payload.workBranch ?? `agent/${id}`;
      const remote = state.remoteHeads.get(branch);
      const refused = payload.expectedHead !== undefined && payload.expectedHead !== null && remote !== payload.expectedHead;
      sessions.set(id, { id, payload, key, status: refused ? "failed" : "running", handoff: null, seq: 1, events: [], messages: [], stopped: false, pullRequest: null, branch, heartbeatAt: Date.now(), activity: null, models: null });
      if (refused) {
        // As the runner's checkout does: the work branch is not at the expected head, so nothing starts.
        const [owner = "", name = ""] = (payload.repository ?? "").split("/");
        const failed = { outcome: "failed", agent: payload.agent, summary: "", repo: { owner, name, baseBranch: "main" }, branch, headSha: null, commits: 0, pushed: false, pullRequest: null, rescue: null, structured: null, cost: {}, error: { code: remote === undefined ? "unsupported_target" : "work_target_moved", message: "refused" } } as unknown as NonNullable<SessionView["handoff"]>;
        const session = sessions.get(id)!;
        session.handoff = failed;
        session.seq++;
        session.events.push({ seq: session.seq, type: "session.failed", data: { handoff: failed } });
      }
      byKey.set(key, id);
      return Effect.succeed({ sessionId: id, replayed: false });
    }),
    message: (sessionId, payload) => Effect.suspend(() => {
      const session = sessions.get(sessionId);
      if (session === undefined) return Effect.fail(missing());
      if (!session.messages.some((item) => item.messageId === payload.messageId)) {
        session.messages.push({ text: payload.text, messageId: payload.messageId, mcp: payload.mcp });
        session.status = "running";
        session.handoff = null;
        session.seq++;
      }
      return Effect.void;
    }),
    stop: (sessionId) => Effect.suspend(() => {
      const session = sessions.get(sessionId);
      if (session === undefined) return Effect.fail(missing());
      session.stopped = true;
      session.status = "stopped";
      return Effect.void;
    }),
    get: (sessionId) => Effect.suspend(() => {
      const session = sessions.get(sessionId);
      return session === undefined ? Effect.fail(missing()) : Effect.succeed(view(session));
    }),
    events: (sessionId, after) => Effect.suspend(() => {
      const session = sessions.get(sessionId);
      if (session === undefined) return Effect.fail(missing());
      const events = session.events.filter((event) => event.seq > after);
      return Effect.succeed({ events, firstSeq: 1, lastSeq: session.seq } as never);
    }),
    agents: Effect.suspend(() => Effect.succeed([...state.agents])),
    capabilities: Effect.suspend(() => Effect.succeed([...state.capabilities])),
  };
  return {
    port, sessions, state,
    /** Finish a session's current turn with a handoff, as the control plane would. */
    finish(sessionId: string, result: NonNullable<SessionView["handoff"]>, status: SessionView["status"] = "completed") {
      const session = sessions.get(sessionId)!;
      session.status = status;
      // The runtime writes the session's own branch and pushes to it.
      const finished = result.pushed && result.branch === "" ? { ...result, branch: session.branch } as typeof result : result;
      if (finished.pushed && finished.headSha !== null) state.remoteHeads.set(finished.branch, finished.headSha);
      if (finished.pushed && finished.headSha !== null && finished.pullRequest !== null) state.published.set(finished.pullRequest.url, { sha: finished.headSha, branch: finished.branch });
      // As the runner does: a pinned read-only session reports the commit it had checked out (unless a test says otherwise).
      const pin = session.payload.inspectHead;
      result = pin !== undefined && !finished.pushed && finished.inspected === undefined ? { ...finished, inspected: { startHead: pin, head: pin } } as typeof finished : finished;
      session.handoff = result;
      session.seq++;
      session.events.push({ seq: session.seq, type: "turn_completed", data: { handoff: result } });
    },
    running: () => [...sessions.values()].filter((session) => session.status === "running" && !session.stopped),
    byAgent: (agent: string) => [...sessions.values()].filter((session) => session.payload.agent === agent),
  };
};

export type FakeSortie = ReturnType<typeof makeFakeSortie>;

/**
 * A GitHub that, unless told otherwise, agrees with what the coder reported: the PR is open, in the repository, its head
 * is the coder's latest pushed SHA and every check passed. Tests move the head, close the PR or break CI explicitly.
 */
export const makeFakeGitHub = (sortie: FakeSortie) => {
  const overrides = new Map<string, Partial<PullRequestObservation>>();
  const state = { failure: null as GitHubFailure | null, pullRequestCalls: 0 };
  /** GitHub keeps a PR after the session that opened it is gone. */
  const known = new Map<string, { sha: string; branch: string }>();
  const coderHead = (url: string) => {
    const sessions = [...sortie.sessions.values()].filter((session) => session.payload.agent === "coder" && (session.handoff?.pullRequest?.url ?? session.pullRequest?.url) === url);
    const latest = sessions.at(-1)?.handoff;
    if (latest === undefined || latest === null) return known.get(url) ?? sortie.state.published.get(url) ?? null;
    const head = { sha: latest.headSha ?? "", branch: latest.branch };
    known.set(url, head);
    return head;
  };
  const port: GitHubPort = {
    pullRequest: (ref) => Effect.suspend(() => {
      state.pullRequestCalls++;
      if (state.failure !== null) return Effect.fail(state.failure);
      const head = coderHead(ref.pullRequestUrl);
      if (head === null) return Effect.fail(new GitHubFailure({ kind: "missing", code: "not_found" }));
      const number = Number(ref.pullRequestUrl.split("/").at(-1));
      return Effect.succeed({
        repository: ref.repository, number, url: ref.pullRequestUrl, state: "open", merged: false,
        headSha: head.sha, headRef: head.branch, headRepository: ref.repository, ...overrides.get(ref.pullRequestUrl),
      } satisfies PullRequestObservation);
    }),
  };
  return {
    port, state,
    /** Change what GitHub reports for a pull request, e.g. a head pushed outside Board. */
    set: (url: string, change: Partial<PullRequestObservation> | null) => { if (change === null) overrides.delete(url); else overrides.set(url, { ...overrides.get(url), ...change }); },
    reset: () => { overrides.clear(); state.failure = null; },
  };
};

export type FakeGitHub = ReturnType<typeof makeFakeGitHub>;

export const makeHarness = async (overrides: { config?: Partial<EngineConfig>; slack?: SlackPost | null; slackStatus?: SlackStatus | null; team?: Board; github?: GitHubPort | null } = {}) => {
  if (databaseUrl === undefined) throw new Error("BOARD_TEST_DATABASE_URL is required");
  const name = `board_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.toString(), max: 6 });
  const store = makeStore(pool);
  const links = makeLinks(pool);
  await Effect.runPromise(store.initialize);
  await Effect.runPromise(links.initialize);
  const team: Board = overrides.team ?? board({ backend: local({ memory: true }) });
  const sortie = makeFakeSortie();
  const config = testConfig(overrides.config);
  const github = makeFakeGitHub(sortie);
  /** Moves the engine's clock forward without sleeping. */
  const clock = { offset: 0 };
  const engine = makeEngine({ config, store, links, board: team, sortie: sortie.port, slack: overrides.slack ?? null, slackStatus: overrides.slackStatus ?? null, github: overrides.github === undefined ? github.port : overrides.github, now: () => Date.now() + clock.offset });
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  return {
    pool, store, links, team, sortie, github, clock, config, engine, run, url: url.toString(),
    pass: async (times = 1) => { for (let index = 0; index < times; index++) await run(engine.pass("test-worker")); },
    close: async () => {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
};

export type Harness = Awaited<ReturnType<typeof makeHarness>>;
