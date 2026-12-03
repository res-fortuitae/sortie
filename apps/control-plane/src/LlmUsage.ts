/**
 * What a session spends through `/llm`, as Anthropic's answers report it: the
 * runner's own account is the VM's word for it.
 */
import { DurableStore, type SessionKey } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** Longer than any session may be prompted again. */
export const USAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class LlmUsage extends Context.Service<
  LlmUsage,
  {
    readonly spent: (sessionKey: SessionKey) => Effect.Effect<number, DurableStore.StoreError>;
    readonly add: (sessionKey: SessionKey, usd: number) => Effect.Effect<void, DurableStore.StoreError>;
    readonly expire: Effect.Effect<void, DurableStore.StoreError>;
  }
>()("@sortie/control-plane/LlmUsage") {}

const SPENT = DurableStore.storeFamily("llm:", Schema.Struct({ usd: Schema.Finite, at: Schema.Int }));

export const makeLlmUsage = (store: DurableStore.DurableStore): LlmUsage["Service"] => ({
  spent: (sessionKey) =>
    store.get(SPENT.key(sessionKey)).pipe(Effect.map(Option.match({ onNone: () => 0, onSome: ({ usd }) => usd }))),
  add: (sessionKey, usd) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      yield* store.modify(SPENT.key(sessionKey), (current) => [
        undefined,
        Option.some({ usd: usd + Option.match(current, { onNone: () => 0, onSome: (entry) => entry.usd }), at }),
      ]);
    }),
  expire: Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const expired = (yield* store.list(SPENT)).filter(({ value }) => value.at + USAGE_TTL_MS <= now);
    yield* store.write(expired.map(({ suffix }) => DurableStore.remove(SPENT.key(suffix))));
  }),
});

// ── pricing ────────────────────────────────────────────────────────────────

/**
 * USD per million tokens, as listed for the first-party API at
 * https://platform.claude.com/docs/en/about-claude/pricing.md (read 2026-12-04).
 */
interface Price {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
}

const FABLE_5_2: Price = { input: 8, output: 40, cacheRead: 0.2 };
const FABLE_5_1: Price = { input: 10, output: 50, cacheRead: 0.25 };
const FABLE_5: Price = { input: 10, output: 50, cacheRead: 1 };
const OPUS_5: Price = { input: 5, output: 25, cacheRead: 0.5 };
const HAIKU_5_5: Price = { input: 0.1, output: 0.5, cacheRead: 0.01 };
const HAIKU_5_5_LONG: Price = { input: 0.5, output: 2.5, cacheRead: 0.05 };
const PRICES: ReadonlyMap<string, Price> = new Map([
  ["claude-fable-5-2", FABLE_5_2],
  ["claude-mythos-5-2", FABLE_5_2],
  ["claude-fable-5-1", FABLE_5_1],
  ["claude-mythos-5-1", FABLE_5_1],
  ["claude-fable-5", FABLE_5],
  ["claude-mythos-5", FABLE_5],
  ["claude-opus-5-5", { input: 4, output: 20, cacheRead: 0.2 }],
  ["claude-opus-5", OPUS_5],
  ["claude-opus-4-8", OPUS_5],
  ["claude-opus-4-7", OPUS_5],
  ["claude-opus-4-6", OPUS_5],
  ["claude-opus-4-5", OPUS_5],
  ["claude-sonnet-5-5", { input: 2, output: 10, cacheRead: 0.1 }],
  ["claude-sonnet-5", { input: 2, output: 10, cacheRead: 0.2 }],
  ["claude-sonnet-4-6", { input: 3, output: 15, cacheRead: 0.3 }],
  ["claude-haiku-4-5", { input: 1, output: 5, cacheRead: 0.1 }],
]);
/** The highest price on that page (Opus 4.1): a model not listed here is billed at it. */
const DEAREST: Price = { input: 15, output: 75, cacheRead: 1.5 };
/** Haiku 5.5 alone costs more when the prompt is longer. */
const LONG_PROMPT_TOKENS = 100_000;
/** The dearer of the two cache lifetimes, relative to input. */
const CACHE_WRITE = 2;
const FAST_MODE = 2;
const US_INFERENCE = 1.1;
const USD_PER_WEB_SEARCH = 0.01;

const priceOf = (model: string, promptTokens: number): Price => {
  const name = model.replace(/-\d{8}$/, "");
  if (name === "claude-haiku-5-5") return promptTokens > LONG_PROMPT_TOKENS ? HAIKU_5_5_LONG : HAIKU_5_5;
  return PRICES.get(name) ?? DEAREST;
};

const Maybe = <S extends Schema.Constraint>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));
const Tokens = {
  input_tokens: Maybe(Schema.Finite),
  output_tokens: Maybe(Schema.Finite),
  cache_creation_input_tokens: Maybe(Schema.Finite),
  cache_read_input_tokens: Maybe(Schema.Finite),
};
const Iteration = Schema.Struct({ ...Tokens, model: Maybe(Schema.String) });
export const Usage = Schema.Struct({
  ...Tokens,
  speed: Maybe(Schema.String),
  inference_geo: Maybe(Schema.String),
  server_tool_use: Maybe(Schema.Struct({ web_search_requests: Maybe(Schema.Finite) })),
  /** Compactions, and advisors on models of their own, are only counted here. */
  iterations: Maybe(Schema.Array(Iteration)),
});
export type Usage = typeof Usage.Type;

const tokenCost = (models: ReadonlyArray<string>, usage: Omit<typeof Iteration.Type, "model">): number => {
  const input = usage.input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  const costs = models.map((model) => {
    const price = priceOf(model, input + written + read);
    return (input + written * CACHE_WRITE) * price.input + read * price.cacheRead + output * price.output;
  });
  return Math.max(0, ...costs) / 1_000_000;
};

/** `models`: the one asked for and the one that answered; the dearer one counts. Code execution time is not counted. */
export const costOf = (models: ReadonlyArray<string>, usage: Usage): number => {
  const iterations = (usage.iterations ?? []).reduce(
    (sum, { model, ...tokens }) => sum + tokenCost(typeof model === "string" ? [model] : models, tokens),
    0,
  );
  const factor = (usage.speed === "fast" ? FAST_MODE : 1) * (usage.inference_geo === "us" ? US_INFERENCE : 1);
  const searches = usage.server_tool_use?.web_search_requests ?? 0;
  return Math.max(tokenCost(models, usage), iterations) * factor + searches * USD_PER_WEB_SEARCH;
};

// ── reading an answer ──────────────────────────────────────────────────────

const Answer = { usage: Maybe(Usage), model: Maybe(Schema.String) };
const Frame = Schema.Struct({ ...Answer, message: Maybe(Schema.Struct(Answer)) });
const decodeFrame = Schema.decodeOption(Schema.fromJsonString(Frame));

/** Characters a token is worth when an answer was cut before it said. */
const CHARS_PER_TOKEN = 3;
/** An answer that is not a stream is read up to here. */
const MAX_LINE_CHARS = 4 * 1024 * 1024;

interface Reading {
  readonly usage: Usage;
  readonly model: string | undefined;
  readonly line: string;
  readonly chars: number;
}

/** `model`: the one that answered, when it said so. */
export interface Spent {
  readonly usage: Usage;
  readonly model: string | undefined;
}

const merge = (a: Usage, b: Usage): Usage => ({
  ...a,
  ...Object.fromEntries(Object.entries(b).filter(([, tokens]) => tokens !== null && tokens !== undefined)),
});

/** One line: `data: {…}` of an event stream, or a whole JSON answer. */
const readLine = (reading: Reading, line: string): Reading => {
  const json = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
  const frame = json.startsWith("{") ? decodeFrame(json) : Option.none();
  return Option.match(frame, {
    onNone: () => reading,
    onSome: ({ usage, model, message }) => ({
      ...reading,
      model: message?.model ?? model ?? reading.model,
      usage: merge(merge(reading.usage, message?.usage ?? {}), usage ?? {}),
    }),
  });
};

const read = (reading: Reading, text: string): Reading => {
  const lines = `${reading.line}${text}`.split("\n");
  const rest = lines.pop() ?? "";
  const next = lines.reduce(readLine, { ...reading, chars: reading.chars + text.length });
  return { ...next, line: rest.slice(0, MAX_LINE_CHARS) };
};

/** The tokens an answer cost, whether or not it was read to its end. */
const summary = (reading: Reading, ended: boolean): Spent => {
  const { usage, model, chars } = readLine(reading, reading.line);
  const guess = Math.ceil(chars / CHARS_PER_TOKEN);
  return { model, usage: ended ? usage : { ...usage, output_tokens: Math.max(usage.output_tokens ?? 0, guess) } };
};

/** Passes an answer's bytes on unchanged; `record` is told its usage once it ended or was given up. */
export const metered = <E>(
  body: Stream.Stream<Uint8Array, E>,
  record: (spent: Spent) => Effect.Effect<void>,
): Stream.Stream<Uint8Array, E> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const decoder = new TextDecoder();
      const reading = yield* Ref.make<Reading>({ usage: {}, model: undefined, line: "", chars: 0 });
      const ended = yield* Ref.make(false);
      return body.pipe(
        Stream.tap((bytes) => Ref.update(reading, (so) => read(so, decoder.decode(bytes, { stream: true })))),
        Stream.concat(Stream.fromEffectDrain(Ref.set(ended, true))),
        // However it ends: a reader that leaves early is no failure.
        Stream.ensuring(
          Effect.all([Ref.get(reading), Ref.get(ended)]).pipe(Effect.flatMap(([all, whole]) => record(summary(all, whole)))),
        ),
      );
    }),
  );
