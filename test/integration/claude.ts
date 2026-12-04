/** A scripted Claude Agent SDK: what `query()` does with each prompt. */
import { BUILTIN_TOOL_NAMES, type Options, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSdk } from "@sortie/runner/ClaudeSdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export interface Turn {
  readonly prompt: string;
  readonly options: Options;
  readonly cwd: string;
  /** Claude's own environment, credential included. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Completes when the runner interrupts the turn. */
  readonly interrupted: Effect.Effect<void>;
}

export type Script = (turn: Turn) => Effect.Effect<ReadonlyArray<SDKMessage>>;

export class Claude extends Context.Service<
  Claude,
  {
    readonly script: (script: Script) => Effect.Effect<void>;
    readonly turns: Effect.Effect<ReadonlyArray<Turn>>;
  }
>()("test/Claude") {}

/** Only the fields the runner reads. */
const sdk = (message: object) => message as SDKMessage;

export const init = sdk({ type: "system", subtype: "init", apiKeySource: "none", permissionMode: "default" });

export const says = (text: string) =>
  sdk({ type: "assistant", message: { id: `m-${text}`, content: [{ type: "text", text }] }, parent_tool_use_id: null });

export const answers = (text: string, more: object = {}) =>
  sdk({ type: "result", subtype: "success", result: text, is_error: false, total_cost_usd: 0.1, num_turns: 1, ...more });

export const limited = (resetsAt: number) =>
  sdk({
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(resetsAt / 1000) },
  });

export const write = (cwd: string, file: string, text: string | Uint8Array) =>
  Effect.promise(() => Bun.write(`${cwd}/${file}`, text));

/** Adds a line to a file and says so. */
export const addsALine: Script = ({ cwd, prompt }) =>
  Effect.gen(function* () {
    const file = Bun.file(`${cwd}/CHANGES.md`);
    const before = yield* Effect.promise(async () => ((await file.exists()) ? file.text() : ""));
    yield* write(cwd, "CHANGES.md", `${before}- ${prompt.length} characters were asked\n`);
    return [init, says("Editing."), answers("Added a line to CHANGES.md.")];
  });

export const layerClaude: Layer.Layer<Claude | ClaudeSdk> = Layer.effectContext(
  Effect.gen(function* () {
    const script = yield* Ref.make<Script>(addsALine);
    const turns = yield* Ref.make<ReadonlyArray<Turn>>([]);
    const context = yield* Effect.context<never>();
    const run = Effect.runPromiseWith(context);

    const query = ({ prompt, options }: { readonly prompt: AsyncIterable<SDKUserMessage>; readonly options: Options }) => {
      const pending = { interrupt: Promise.withResolvers<void>() };
      const messages = (async function* () {
        for await (const message of prompt) {
          pending.interrupt = Promise.withResolvers<void>();
          const { promise } = pending.interrupt;
          const turn: Turn = {
            prompt: String(message.message.content),
            options,
            cwd: options.cwd ?? "",
            env: options.env ?? {},
            interrupted: Effect.promise(() => promise),
          };
          yield* await run(
            Ref.update(turns, (all) => [...all, turn]).pipe(
              Effect.andThen(Ref.get(script)),
              Effect.flatMap((play) => play(turn)),
            ),
          );
        }
      })();
      return {
        initializationResult: () =>
          Promise.resolve({ commands: [], agents: [], output_style: "", available_output_styles: [], models: [], account: {} }),
        interrupt: () => {
          pending.interrupt.resolve();
          return Promise.resolve(undefined);
        },
        close: () => undefined,
        [Symbol.asyncIterator]: () => messages,
      };
    };

    return Context.make(ClaudeSdk, {
      load: Effect.succeed({ builtinTools: BUILTIN_TOOL_NAMES, query }),
    }).pipe(Context.add(Claude, { script: (next) => Ref.set(script, next), turns: Ref.get(turns) }));
  }),
);
