/** Free text of inbound events, cut to what the edge carries. */
import type { InboundEvent } from "./Domain.ts";

const TRUNCATED = "\n\n[truncated]";

/** Bytes of one code point in UTF-8 JSON, escapes included. */
const jsonBytes = (point: number): number => {
  if (point === 0x22 || point === 0x5c) return 2;
  if (point < 0x20) return 6;
  if (point < 0x80) return 1;
  if (point < 0x800) return 2;
  if (point >= 0xd800 && point <= 0xdfff) return 6;
  return point < 0x10000 ? 3 : 4;
};

/** At most `maxBytes` of UTF-8 JSON, cut between characters. */
export const clampText = (text: string, maxBytes: number): string => {
  const room = maxBytes - TRUNCATED.length - 2;
  let bytes = 0;
  let end = 0;
  let index = 0;
  for (const character of text) {
    bytes += jsonBytes(character.codePointAt(0) ?? 0);
    index += character.length;
    if (bytes <= room) end = index;
    if (bytes > maxBytes) return `${text.slice(0, end)}${TRUNCATED}`;
  }
  return text;
};

/** A queue message holds 128 KB, envelope and ids included. */
export const MAX_TITLE_BYTES = 1_000;
export const MAX_BODY_BYTES = 48_000;
export const MAX_CONTEXT_BYTES = 48_000;

/** The event with its free text cut to what a queue message can hold. */
export const clampEvent = <E extends InboundEvent>(event: E): E => {
  if (event._tag === "SessionStarted") {
    const { task } = event;
    return {
      ...event,
      task: {
        ...task,
        title: clampText(task.title, MAX_TITLE_BYTES),
        ...(task.displayTitle === undefined ? {} : { displayTitle: clampText(task.displayTitle, MAX_TITLE_BYTES) }),
        body: clampText(task.body, MAX_BODY_BYTES),
        ...(task.context === undefined ? {} : { context: clampText(task.context, MAX_CONTEXT_BYTES) }),
      },
    };
  }
  return event._tag === "UserPrompted" ? { ...event, body: clampText(event.body, MAX_BODY_BYTES) } : event;
};
