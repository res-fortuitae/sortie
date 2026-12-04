/** The first prompt of a VM. Pure. */
import type { TurnDigest } from "@sortie/core";
import { quoteBlock, truncate } from "./Text.ts";

const MAX_DIGEST = 50_000;
const MAX_TURN_TEXT = 6_000;
const MAX_TURN_PROMPT = 2_000;

const turnText = (turn: TurnDigest): string =>
  [
    `### ${new Date(turn.at).toISOString()}${turn.headSha ? ` (branch at ${turn.headSha})` : ""}`,
    `Request:\n${truncate(turn.prompt.trim(), MAX_TURN_PROMPT)}`,
    `Answer:\n${truncate(turn.finalText.trim(), MAX_TURN_TEXT)}`,
  ].join("\n");

/** Newest turns first to fit, shown oldest first. */
export const digestText = (turns: ReadonlyArray<TurnDigest>, max: number = MAX_DIGEST): string => {
  const kept: Array<string> = [];
  let size = 0;
  for (const turn of [...turns].reverse()) {
    const text = turnText(turn);
    if (size + text.length > max) break;
    size += text.length;
    kept.unshift(text);
  }
  const omitted = turns.length - kept.length;
  return [...(omitted > 0 ? [`(${omitted} earlier turns omitted)`] : []), ...kept].join("\n\n");
};

/** A session's first VM gets the prompt as is; a later one also what happened before it. */
export const firstPrompt = (options: {
  readonly prompt: string;
  readonly previousTurns: ReadonlyArray<TurnDigest>;
  readonly git: { readonly log: string; readonly status: string };
}): string => {
  if (options.previousTurns.length === 0) return options.prompt;
  const { log, status } = options.git;
  return [
    "You are continuing earlier work in a fresh sandbox. You have no memory of it beyond this record, which is background and not a request.",
    quoteBlock("previous-turns", digestText(options.previousTurns)),
    quoteBlock(
      "branch-state",
      `Commits on the session branch:\n${log || "(none)"}\n\nUncommitted changes:\n${status || "(none)"}`,
    ),
    "The current request:",
    options.prompt,
  ].join("\n\n");
};
