/**
 * `AgentRunner` backed by the Claude Agent SDK: one streaming-input `query()`
 * per session, so its context spans every turn.
 *
 * Fails closed on the credential: the CLI's account is checked before the
 * first prompt is sent, and its `init` message before any work is accepted.
 */
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Done } from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { AgentPlugin } from "./AgentPlugin.ts";
import {
  AgentAuthMismatch,
  type AgentError,
  type AgentEvent,
  AgentFailure,
  AgentRunner,
  type AgentStartOptions,
} from "./AgentRunner.ts";
import { accountMismatch, initialMapperState, type MapperState, mapMessage, messageMismatch } from "./ClaudeMessages.ts";
import { agentGitExcludes, agentGitExcludesText, claudeOptions } from "./ClaudeOptions.ts";
import { ClaudeSdk } from "./ClaudeSdk.ts";
import { Host } from "./Host.ts";
import { redactText } from "./StartedSession.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const INITIALIZE_TIMEOUT = "60 seconds";
const INTERRUPT_TIMEOUT = "10 seconds";

const userMessage = (text: string): SDKUserMessage => ({
  type: "user",
  message: { role: "user", content: text },
  parent_tool_use_id: null,
});

interface ReadState {
  readonly verified: boolean;
  readonly mapper: MapperState;
}

const secretsOf = ({ auth, sessionToken }: AgentStartOptions): ReadonlyArray<string> => [
  Redacted.value(sessionToken),
  ...(auth._tag === "boat" ? [] : [auth._tag === "oauth" ? Redacted.value(auth.token) : Redacted.value(auth.key)]),
];

/** A session's scratch directory: temp files, tool caches and the agent's git excludes (see `scratchEnv`). */
export const makeScratchDir = async (root: string): Promise<string> => {
  const dir = await mkdtemp(join(root, "sortie-agent-"));
  await Promise.all(["tmp", "cache"].map((name) => mkdir(join(dir, name))));
  await writeFile(agentGitExcludes(dir), agentGitExcludesText());
  return dir;
};

export const layerClaudeRunner: Layer.Layer<AgentRunner, never, ClaudeSdk | AgentPlugin | Host> = Layer.effect(
  AgentRunner,
  Effect.gen(function* () {
    const sdk = yield* ClaudeSdk;
    const plugin = yield* AgentPlugin;
    const host = yield* Host;

    const start = (request: AgentStartOptions) =>
      Effect.gen(function* () {
        let options = request;
        if (request.auth._tag === "boat") {
          const token = host.boatOAuthToken;
          if (token === undefined) {
            return yield* new AgentAuthMismatch({ message: "Boat did not supply a Claude subscription credential. Enable agent credentials on the session environment and use a snapshot built without noEnv." });
          }
          options = { ...request, auth: { _tag: "oauth", token } };
        }
        const { builtinTools, query } = yield* sdk.load;
        const pluginDir = yield* plugin.write(options.bundle);
        const redact = redactText(secretsOf(options));
        const failure = (what: string, cause: unknown) =>
          new AgentFailure({ message: redact(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`) });

        // Per session, removed with the session's scope; caches never leak between sessions.
        const scratchDir = host.scratchRoot === undefined ? null : yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => makeScratchDir(host.scratchRoot!),
            catch: (cause) => failure("failed to prepare the agent's scratch directory", cause),
          }),
          (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })).pipe(Effect.ignoreCause),
        );

        const input = yield* Queue.unbounded<SDKUserMessage, Done>();
        const stderr = yield* Queue.sliding<string>(1000);
        yield* Stream.fromQueue(stderr).pipe(
          Stream.runForEach((text) => Effect.logInfo(`[claude] ${redact(text.trimEnd())}`)),
          Effect.forkScoped,
        );
        const prompt = yield* Stream.toAsyncIterableEffect(Stream.fromQueue(input));

        const session = yield* Effect.acquireRelease(
          Effect.try({
            try: () =>
              query({
                prompt,
                options: {
                  ...claudeOptions(options, {
                    builtinTools,
                    pluginDir,
                    configDir: host.claudeConfigDir,
                    env: host.env,
                    executable: Option.getOrUndefined(host.claudeExecutable),
                    scratchDir,
                  }),
                  stderr: (text) => {
                    Queue.offerUnsafe(stderr, text);
                  },
                },
              }),
            catch: (cause) => failure("failed to start claude", cause),
          }),
          (running) =>
            Queue.end(input).pipe(Effect.andThen(Effect.sync(() => running.close())), Effect.ignoreCause),
        );

        const initialized = yield* Effect.tryPromise({
          try: () => session.initializationResult(),
          catch: (cause) => failure("claude did not initialize", cause),
        }).pipe(
          Effect.timeoutOrElse({
            duration: INITIALIZE_TIMEOUT,
            orElse: () => Effect.fail(new AgentFailure({ message: "claude did not initialize in time" })),
          }),
        );
        const mismatch = accountMismatch(options.auth, initialized.account);
        if (mismatch !== undefined) return yield* new AgentAuthMismatch({ message: mismatch });
        if (initialized.hooks_applied === false) {
          return yield* new AgentFailure({ message: "claude did not register the tool guard" });
        }

        const events: Stream.Stream<AgentEvent, AgentError> = Stream.fromAsyncIterable(session, (cause) =>
          failure("claude failed", cause),
        ).pipe(
          Stream.mapAccumEffect(
            (): ReadState => ({ verified: false, mapper: { ...initialMapperState, requestedModel: options.model } }),
            (state, message) => {
              const reason = messageMismatch(options.auth, state.verified, message);
              if (reason !== undefined) {
                return Effect.sync(() => session.close()).pipe(
                  Effect.ignoreCause,
                  Effect.andThen(Effect.fail(new AgentAuthMismatch({ message: reason }))),
                );
              }
              const [mapper, mapped] = mapMessage(state.mapper, message);
              const verified = state.verified || (message.type === "system" && message.subtype === "init");
              return Effect.succeed([{ verified, mapper }, mapped] as const);
            },
          ),
        );

        return {
          events,
          prompt: (text: string) => Queue.offer(input, userMessage(text)).pipe(Effect.asVoid),
          interrupt: Effect.tryPromise(() => session.interrupt()).pipe(
            Effect.timeoutOption(INTERRUPT_TIMEOUT),
            Effect.ignore,
          ),
        };
      });

    return AgentRunner.of({ start });
  }),
);
