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

/** USD per million tokens. */
interface Price {
  readonly input: number;
  readonly output: number;
}

/** A model nobody listed is billed as the dearest one: the budget must hold. */
const DEAREST: Price = { input: 15, output: 75 };
const PRICES: ReadonlyArray<readonly [RegExp, Price]> = [
  [/haiku/, { input: 1, output: 5 }],
  [/sonnet/, { input: 3, output: 15 }],
  [/opus-(?:4-[5-9]|[5-9])/, { input: 5, output: 25 }],
];

const priceOf = (model: string): Price => PRICES.find(([name]) => name.test(model))?.[1] ?? DEAREST;

const Tokens = Schema.optionalKey(Schema.NullOr(Schema.Finite));
export const Usage = Schema.Struct({
  input_tokens: Tokens,
  output_tokens: Tokens,
  cache_creation_input_tokens: Tokens,
  cache_read_input_tokens: Tokens,
});
export type Usage = typeof Usage.Type;

export const costOf = (model: string, usage: Usage): number => {
  const { input, output } = priceOf(model);
  const read = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  // The dearer of the two cache lifetimes.
  const inputTokens = (usage.input_tokens ?? 0) + written * 2 + read * 0.1;
  return (inputTokens * input + (usage.output_tokens ?? 0) * output) / 1_000_000;
};

// ── reading an answer ──────────────────────────────────────────────────────

const Frame = Schema.Struct({
  usage: Schema.optionalKey(Schema.NullOr(Usage)),
  message: Schema.optionalKey(Schema.Struct({ usage: Schema.optionalKey(Schema.NullOr(Usage)) })),
});
const decodeFrame = Schema.decodeOption(Schema.fromJsonString(Frame));

/** Characters a token is worth when an answer was cut before it said. */
const CHARS_PER_TOKEN = 3;
/** An answer that is not a stream is read up to here. */
const MAX_LINE_CHARS = 4 * 1024 * 1024;

interface Reading {
  readonly usage: Usage;
  readonly line: string;
  readonly chars: number;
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
    onSome: ({ usage, message }) => ({
      ...reading,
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
const usageOf = (reading: Reading, ended: boolean): Usage => {
  const { usage, chars } = readLine(reading, reading.line);
  const guess = Math.ceil(chars / CHARS_PER_TOKEN);
  return ended ? usage : { ...usage, output_tokens: Math.max(usage.output_tokens ?? 0, guess) };
};

/** Passes an answer's bytes on unchanged; `record` is told its usage once it ended or was given up. */
export const metered = <E>(
  body: Stream.Stream<Uint8Array, E>,
  record: (usage: Usage) => Effect.Effect<void>,
): Stream.Stream<Uint8Array, E> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const decoder = new TextDecoder();
      const reading = yield* Ref.make<Reading>({ usage: {}, line: "", chars: 0 });
      const ended = yield* Ref.make(false);
      return body.pipe(
        Stream.tap((bytes) => Ref.update(reading, (so) => read(so, decoder.decode(bytes, { stream: true })))),
        Stream.concat(Stream.fromEffectDrain(Ref.set(ended, true))),
        // However it ends: a reader that leaves early is no failure.
        Stream.ensuring(
          Effect.all([Ref.get(reading), Ref.get(ended)]).pipe(Effect.flatMap(([all, whole]) => record(usageOf(all, whole)))),
        ),
      );
    }),
  );
