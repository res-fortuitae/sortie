/** The Claude Agent SDK as a service: one `query()` per agent session. */
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AgentFailure } from "./AgentRunner.ts";

export type ClaudeQuery = Pick<Query, "initializationResult" | "interrupt" | "close" | typeof Symbol.asyncIterator>;

export interface ClaudeSdkModule {
  readonly builtinTools: ReadonlyArray<string>;
  readonly query: (input: { readonly prompt: AsyncIterable<SDKUserMessage>; readonly options: Options }) => ClaudeQuery;
}

export class ClaudeSdk extends Context.Service<
  ClaudeSdk,
  { readonly load: Effect.Effect<ClaudeSdkModule, AgentFailure> }
>()("@sortie/runner/ClaudeSdk") {}

/**
 * Imported when first used: the SDK spawns a native binary found relative to
 * its own module, so the runner bundle keeps it external (see `Sandbox.ts`).
 */
export const layerClaudeSdk: Layer.Layer<ClaudeSdk> = Layer.succeed(ClaudeSdk, {
  load: Effect.tryPromise({
    try: () => import("@anthropic-ai/claude-agent-sdk"),
    catch: (cause) => new AgentFailure({ message: `cannot load @anthropic-ai/claude-agent-sdk: ${String(cause)}` }),
  }).pipe(Effect.map((sdk) => ({ builtinTools: sdk.BUILTIN_TOOL_NAMES, query: sdk.query }))),
});
