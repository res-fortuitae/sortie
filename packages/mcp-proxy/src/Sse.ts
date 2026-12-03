/**
 * Incremental SSE parsing. Frames are re-serialised from what was parsed, never
 * copied, so the client cannot read a frame differently from the filter.
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export class SseFrameTooLarge extends Schema.TaggedError<SseFrameTooLarge>()("SseFrameTooLarge", {
  max: Schema.Int,
}) {}

export interface SseFrame {
  readonly comments: ReadonlyArray<string>;
  readonly event?: string;
  readonly id?: string;
  readonly retry?: string;
  /** Absent: no `data` line at all. */
  readonly data?: string;
}

export interface SseState {
  /** Complete lines of the open frame, each ended by `\n`. */
  readonly lines: string;
  /** The line whose end has not arrived. */
  readonly line: string;
  /** The last chunk ended in `\r`: a leading `\n` belongs to it. */
  readonly skipLineFeed: boolean;
}

export const initial: SseState = { lines: "", line: "", skipLineFeed: false };

const parseFrame = (lines: string): SseFrame => {
  const comments: Array<string> = [];
  const data: Array<string> = [];
  const fields: { event?: string; id?: string; retry?: string } = {};
  for (const line of lines.slice(0, -1).split("\n")) {
    const colon = line.indexOf(":");
    if (colon === 0) {
      comments.push(line.slice(1));
      continue;
    }
    const name = colon === -1 ? line : line.slice(0, colon);
    const rest = colon === -1 ? "" : line.slice(colon + 1);
    const value = rest.startsWith(" ") ? rest.slice(1) : rest;
    if (name === "data") data.push(value);
    else if (name === "event") fields.event = value;
    else if (name === "id" && !value.includes("\0")) fields.id = value;
    else if (name === "retry" && /^\d+$/.test(value)) fields.retry = value;
  }
  return { comments, ...fields, ...(data.length > 0 ? { data: data.join("\n") } : {}) };
};

/** `max` bounds one frame, in UTF-16 code units. */
export const feed = (
  state: SseState,
  text: string,
  max: number,
): Result.Result<readonly [SseState, ReadonlyArray<SseFrame>], SseFrameTooLarge> => {
  if (text === "") return Result.succeed([state, []]);
  const parts = (state.skipLineFeed && text.startsWith("\n") ? text.slice(1) : text).split(/\r\n|\n|\r/);
  const frames: Array<SseFrame> = [];
  let { lines, line } = state;
  for (const [index, part] of parts.entries()) {
    line += part;
    if (lines.length + line.length > max) return Result.fail(new SseFrameTooLarge({ max }));
    if (index === parts.length - 1) break;
    if (line !== "") {
      lines += `${line}\n`;
      line = "";
    } else if (lines !== "") {
      frames.push(parseFrame(lines));
      lines = "";
    }
  }
  return Result.succeed([{ lines, line, skipLineFeed: text.endsWith("\r") }, frames]);
};

const field = (name: string, value: string) => `${name}:${value === "" ? "" : ` ${value}`}\n`;

export const serialize = (frame: SseFrame): string =>
  [
    ...frame.comments.map((comment) => `:${comment}\n`),
    ...(frame.event === undefined ? [] : [field("event", frame.event)]),
    ...(frame.id === undefined ? [] : [field("id", frame.id)]),
    ...(frame.retry === undefined ? [] : [field("retry", frame.retry)]),
    ...(frame.data === undefined ? [] : frame.data.split("\n").map((line) => field("data", line))),
    "\n",
  ].join("");
