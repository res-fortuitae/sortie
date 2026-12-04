/** What an allowlisted person's comment or label asks for. */
import * as Option from "effect/Option";

export type Command =
  /** `/sortie <agent> …`; without a word after `/sortie`, the default agent. */
  | { readonly _tag: "Run"; readonly agent: Option.Option<string>; readonly text: string }
  /** `/sortie stop`. */
  | { readonly _tag: "Stop" }
  /** Plain text: a follow-up if the thread has a session. */
  | { readonly _tag: "Prompt"; readonly text: string }
  /** Empty, or meant for another tool (`!board …`, `/rebase`). */
  | { readonly _tag: "Ignore" };

const SORTIE = /^\/sortie(?=\s|$)[^\S\n]*([^\s]*)([\s\S]*)$/i;
const FOREIGN = /^(?:!board\b|\/[a-z])/i;

export const parseCommand = (comment: string): Command => {
  const text = comment.replace(/\r\n?/g, "\n").trim();
  const match = SORTIE.exec(text);
  if (match !== null) {
    const word = (match[1] ?? "").toLowerCase();
    if (word === "stop") return { _tag: "Stop" };
    return { _tag: "Run", agent: word === "" ? Option.none() : Option.some(word), text: (match[2] ?? "").trim() };
  }
  return text === "" || FOREIGN.test(text) ? { _tag: "Ignore" } : { _tag: "Prompt", text };
};

const LABEL = /^agent:\s*(\S+)$/i;

/** The agent an `agent:<name>` label names. */
export const labelAgent = (label: string): Option.Option<string> =>
  Option.map(Option.fromNullishOr(LABEL.exec(label.trim())?.[1]), (name) => name.toLowerCase());
