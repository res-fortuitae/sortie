/** What people ask of a session. Resolve repository selection, then commit; the lanes run it. */
import {
  AgentRegistry,
  type AgentBundle,
  Crypto,
  type InboundEvent,
  type RepoRef,
  sessionKey,
  type SessionErrorCode,
  type SessionStarted,
  type StopRequested,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { effectiveLimits } from "../Limits.ts";
import * as Machine from "../Machine.ts";
import { branchName, followUpText, isBranchName } from "../Prompt.ts";
import { LIVE, type SessionState } from "../Record.ts";
import { EnvironmentCatalog, RepositoryBranches, SessionSettings } from "../services.ts";
import { RunCredentials, type SessionCredentials } from "./Credentials.ts";
import { resolveRepository } from "./Repository.ts";
import { type Op, SessionCommit } from "./SessionCommit.ts";
import { grantOf, type SessionGrant, type SessionView, SessionViews } from "./SessionViews.ts";

export type StartResult =
  | { readonly _tag: "Accepted"; readonly replayed: boolean; readonly session: SessionView }
  /** Nothing was created. */
  | { readonly _tag: "Rejected"; readonly code: SessionErrorCode; readonly message: string };

export type PromptResult =
  | { readonly _tag: "Accepted"; readonly replayed: boolean; readonly session: SessionView }
  /** Told to the requester as a warning, too. */
  | { readonly _tag: "Rejected"; readonly reason: "handoff_not_allowed" | "unknown_agent" | "repository_not_allowed"; readonly message: string }
  | { readonly _tag: "UnknownSession" };

export type UserPrompted = Extract<InboundEvent, { _tag: "UserPrompted" }>;

export class SessionRequests extends Context.Service<
  SessionRequests,
  {
    readonly start: (event: SessionStarted, origin: string) => Op<StartResult>;
    readonly prompt: (event: UserPrompted, credentials?: SessionCredentials) => Op<PromptResult>;
    readonly stop: Op<SessionView | null>;
    readonly requestStop: (event: StopRequested) => Op<SessionView | null>;
    readonly resume: Op<SessionView | null>;
    readonly view: Op<SessionView | null>;
    readonly authorize: (token: string) => Op<SessionGrant | null>;
    readonly audit: (calls: ReadonlyArray<Machine.McpCall>) => Op<void>;
  }
>()("@sortie/session/SessionRequests") {}

const reject = (code: SessionErrorCode, message: string): StartResult => ({ _tag: "Rejected", code, message });

export const layerSessionRequests: Layer.Layer<
  SessionRequests,
  never,
  SessionCommit | SessionViews | RunCredentials | AgentRegistry | EnvironmentCatalog | RepositoryBranches | SessionSettings
> = Layer.effect(
  SessionRequests,
  Effect.gen(function* () {
    const { load, create, commit } = yield* SessionCommit;
    const views = yield* SessionViews;
    const runCredentials = yield* RunCredentials;
    const agents = yield* AgentRegistry;
    const environments = yield* EnvironmentCatalog;
    const branches = yield* RepositoryBranches;
    const settings = yield* SessionSettings;
    const source = Option.getOrUndefined(settings.agentSourceRepository)?.trim().toLowerCase();
    const isAgentSource = ({ owner, name }: RepoRef) => source === `${owner}/${name}`.toLowerCase();
    const sourceRefusal = (bundle: AgentBundle, { owner, name }: RepoRef) =>
      `Agent "${bundle.spec.name}" requires allowAgentSource to work on ${owner}/${name}.`;

    /** A start of a session that exists: a redelivery, or a new request in the same thread. */
    const startAgain = (existing: SessionState, event: SessionStarted): Op<StartResult> =>
      Effect.gen(function* () {
        const { messageId } = event;
        const replayed = messageId === undefined || Machine.isDuplicateMessage(existing.record, messageId);
        if (!replayed) {
          // The caller reports source refusals from a repeated start.
          const result = yield* prompt({
            _tag: "UserPrompted",
            source: event.source,
            tenantId: event.tenantId,
            externalSessionId: event.externalSessionId,
            author: event.requester,
            body: followUpText(event.task),
            messageId,
            ...(event.at === undefined ? {} : { at: event.at }),
            ...(event.hints.agent === undefined ? {} : { agent: event.hints.agent }),
          }, {}, false);
          if (result._tag === "Rejected" && result.reason === "repository_not_allowed") {
            return reject(result.reason, result.message);
          }
        }
        return { _tag: "Accepted", replayed, session: yield* views.of((yield* load) ?? existing) };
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
        let repo = resolveRepository(bundle.success, environment, event.hints);
        if ("refused" in repo) return reject("repository_not_allowed", repo.refused);
        if (isAgentSource(repo) && bundle.success.spec.allowAgentSource !== true) {
          return reject("repository_not_allowed", sourceRefusal(bundle.success, repo));
        }
        if (event.hints.repository !== undefined && event.hints.baseBranch === undefined) {
          const resolved = yield* branches.defaultBranch(repo).pipe(Effect.result);
          if (resolved._tag === "Failure") return reject("internal", "Could not resolve the repository's default branch. Please retry.");
          if (!isBranchName(resolved.success)) return reject("repository_not_allowed", "The repository's default branch is invalid.");
          repo = { ...repo, baseBranch: resolved.success };
        }
        const workBranch = event.hints.workBranch;
        if (workBranch !== undefined) {
          // A requester's explicit work target: never a protected line of development, and only for agents that push.
          if (!isBranchName(workBranch)) return reject("repository_not_allowed", `"${workBranch}" is not a branch name.`);
          if (!bundle.success.spec.git.push) {
            return reject("repository_not_allowed", `Agent "${bundle.success.spec.name}" does not push; it cannot be given a work branch.`);
          }
          if (workBranch === repo.baseBranch) return reject("repository_not_allowed", "The work branch cannot be the base branch.");
          const fallback = repo.baseBranch;
          const defaultBranch = yield* branches.defaultBranch(repo).pipe(Effect.orElseSucceed(() => fallback));
          if (workBranch === defaultBranch) return reject("repository_not_allowed", "The work branch cannot be the repository's default branch.");
          const expected = event.hints.expectedHead;
          if (expected !== undefined && expected !== null && !/^[a-f0-9]{40,64}$/.test(expected)) {
            return reject("repository_not_allowed", "The expected head must be a full commit SHA.");
          }
        }
        const inspectHead = event.hints.inspectHead;
        if (inspectHead !== undefined) {
          // A read-only pin of the checkout; a writer's base is its work target instead.
          if (bundle.success.spec.git.push) return reject("repository_not_allowed", `Agent "${bundle.success.spec.name}" pushes; only a read-only agent can be pinned to a commit.`);
          if (!/^[a-f0-9]{40,64}$/i.test(inspectHead)) return reject("repository_not_allowed", "The inspected head must be a full commit SHA.");
        }
        if (repo.baseBranch === (workBranch ?? branchName(event.task, event.externalSessionId))) {
          return reject("repository_not_allowed", `"${repo.baseBranch}" is the session's own branch; it cannot be its base.`);
        }
        const { state, created } = yield* create({ requester: event.requester, task: event.task }, (now) =>
          Machine.create(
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
          ),
        );
        if (!created) return yield* startAgain(state, event);
        return { _tag: "Accepted", replayed: false, session: yield* views.of(state) };
      });

    const prompt = (
      event: UserPrompted,
      credentials: SessionCredentials = {},
      warnOnSourceRefusal = true,
    ): Op<PromptResult> =>
      Effect.gen(function* () {
        const current = yield* load;
        if (current === null) return { _tag: "UnknownSession" };
        const replayed = Machine.isDuplicateMessage(current.record, event.messageId);
        const handTo = event.agent === undefined || event.agent === current.record.agent ? undefined : event.agent;
        let target: AgentBundle | undefined;
        const refuse = (reason: Extract<PromptResult, { _tag: "Rejected" }>["reason"], message: string) =>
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
        if (!replayed && isAgentSource(current.record.repo)) {
          let selected = target;
          if (selected === undefined) {
            const bundle = yield* agents.get(current.record.nextAgent ?? current.record.agent).pipe(Effect.result);
            if (bundle._tag === "Failure") return yield* refuse("unknown_agent", bundle.failure.message);
            selected = bundle.success;
          }
          if (selected.spec.allowAgentSource !== true) {
            const message = sourceRefusal(selected, current.record.repo);
            if (warnOnSourceRefusal) return yield* refuse("repository_not_allowed", message);
            return { _tag: "Rejected", reason: "repository_not_allowed", message };
          }
        }
        const name = target?.spec.name;
        const given = replayed ? {} : credentials;
        const brings = Object.keys(given).length > 0;
        const take = commit((s, now) =>
          Machine.prompt(
            s,
            { text: event.body, messageId: event.messageId, at: event.at, handTo: name, credentials: brings },
            now,
          ),
        );
        const after = yield* brings ? runCredentials.bring(current.record.key, given, take) : take;
        return after === null
          ? { _tag: "UnknownSession" }
          : { _tag: "Accepted", replayed, session: yield* views.of(after) };
      });

    return SessionRequests.of({
      start,
      prompt,
      stop: commit((s, now) => Machine.stop(s, "user", now)).pipe(Effect.flatMap(views.orNull)),
      requestStop: (event) =>
        commit((s, now) => Machine.stopRequested(s, event, now)).pipe(Effect.flatMap(views.orNull)),
      resume: commit(Machine.revive).pipe(Effect.flatMap(views.orNull)),
      view: load.pipe(Effect.flatMap(views.orNull)),
      authorize: (token) =>
        Effect.gen(function* () {
          const state = yield* load;
          if (state === null) return null;
          const { record } = state;
          if (record.tokenHash === null || !LIVE.has(record.status)) return null;
          return Crypto.timingSafeEqual(yield* Crypto.sha256Hex(token), record.tokenHash) ? grantOf(record) : null;
        }),
      audit: (calls) => Effect.asVoid(commit((s) => Machine.mcpCalled(s, calls))),
    });
  }),
);
