import { describe, expect, test } from "bun:test";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sse from "../src/Sse.ts";

const parse = (chunks: ReadonlyArray<string>, max = 1_000_000): Result.Result<ReadonlyArray<Sse.SseFrame>, Sse.SseFrameTooLarge> => {
  let state = Sse.initial;
  const frames: Array<Sse.SseFrame> = [];
  for (const chunk of chunks) {
    const fed = Sse.feed(state, chunk, max);
    if (Result.isFailure(fed)) return Result.fail(fed.failure);
    state = fed.success[0];
    frames.push(...fed.success[1]);
  }
  return Result.succeed(frames);
};

const ok = (chunks: ReadonlyArray<string>) => Result.getOrThrow(parse(chunks));

/** Cut `text` at pseudo-random places, empty chunks included. */
const cut = (text: string, cuts: ReadonlyArray<number>): ReadonlyArray<string> => {
  const at = cuts.map((n) => n % (text.length + 1)).sort((a, b) => a - b);
  return [0, ...at].map((from, i) => text.slice(from, at[i] ?? text.length));
};

const holds = async <A>(arbitrary: Arbitrary.Arbitrary<A>, property: (value: A) => boolean) => {
  const result = await Effect.runPromise(Arbitrary.checkEffect(arbitrary, property, { runs: 500, seed: 7 }));
  expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
};

const Cuts = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5000 })));
const Line = Schema.Literals([
  "data: {\"a\":1}", "data:", "data", "data:  two", "id: 7", "id", "event: message", "retry: 5", "retry: x", ": ping", ":", "other: 1", "", "", "",
  "data: é 😀", "﻿data: x",
]);

describe("SSE parser properties", () => {
  const Input = Arbitrary.schema(
    Schema.Struct({
      lines: Schema.Array(Schema.Struct({ text: Line, end: Schema.Literals(["\n", "\r", "\r\n"]) })),
      cuts: Cuts,
    }),
  );
  const joined = (lines: ReadonlyArray<{ readonly text: string; readonly end: string }>) =>
    lines.map(({ text, end }) => text + end).join("");

  test("chunk boundaries never matter", () =>
    holds(Input, ({ lines, cuts }) => {
      const text = joined(lines);
      return Bun.deepEquals(ok(cut(text, cuts)), ok([text]));
    }));

  test("one code unit at a time equals the whole", () =>
    holds(Input, ({ lines }) => Bun.deepEquals(ok(joined(lines).split("")), ok([joined(lines)]))));

  test("arbitrary text: boundaries never matter and no field contains a line break", () =>
    holds(Arbitrary.schema(Schema.Struct({ text: Schema.String, cuts: Cuts })), ({ text, cuts }) => {
      const whole = ok([text]);
      return (
        Bun.deepEquals(ok(cut(text, cuts)), whole) &&
        whole.every((frame) => [frame.event, frame.id, frame.retry, ...frame.comments].every((v) => !/[\r\n]/.test(v ?? "")))
      );
    }));

  test("serialise then parse is the identity on parsed frames", () =>
    holds(Input, ({ lines }) => {
      // A frame of only unknown fields serialises to nothing a client would dispatch.
      const frames = ok([joined(lines)]).filter((f) => f.comments.length > 0 || Object.keys(f).length > 1);
      return Bun.deepEquals(ok([frames.map(Sse.serialize).join("")]), frames);
    }));

  test("the frame bound holds however the frame is chunked", () =>
    holds(Arbitrary.schema(Cuts), (cuts) => {
      const exact = `data: ${"x".repeat(94)}`;
      return (
        Result.isSuccess(parse(cut(`${exact}\n\n`, cuts), 101)) &&
        Result.isFailure(parse(cut(`${exact}xx\n\n`, cuts), 101))
      );
    }));
});

describe("SSE parser", () => {
  test("CRLF split between chunks ends one line, not two", () => {
    expect(ok(["data: a\r", "\ndata: b\r", "\n\r", "\n"])).toEqual([{ comments: [], data: "a\nb" }]);
  });
  test("an unfinished frame is discarded", () => expect(ok(["data: a\n"])).toEqual([]));
  test("priming frame keeps its empty data and id", () => {
    expect(ok(["id: 1\ndata:\n\n"]).map(Sse.serialize)).toEqual(["id: 1\ndata:\n\n"]);
  });
  test("many small lines count against the bound", () => {
    expect(Result.isFailure(parse(Array.from({ length: 200 }, () => ":\n"), 100))).toBe(true);
  });
  test("a multi-megabyte frame in small chunks is linear", () => {
    const body = "x".repeat(2_000_000);
    const frames = Result.getOrThrow(parse([...(`data: ${body}\n\n`.match(/[^]{1,64}/g) ?? [])], 3_000_000));
    expect(frames[0]?.data?.length).toBe(2_000_000);
  });
});
