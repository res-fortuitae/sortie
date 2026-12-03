import { truncate } from "./Text.ts";

/** A short, single-line commit subject derived from free text. */
export const commitSubject = (text: string, fallback = "Agent changes"): string => {
  const line = text
    .split("\n")
    .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
    .find((l) => l.length > 0);
  return line ? truncate(line, 72) : fallback;
};

/** Commit message with `Co-authored-by` trailers after a blank line. */
export const commitMessage = (message: string, coAuthors: ReadonlyArray<string>): string => {
  const body = message.trim() || "Agent changes";
  const trailers = [...new Set(coAuthors.map((a) => a.trim()).filter((a) => a.length > 0))].map(
    (a) => `Co-authored-by: ${a}`,
  );
  return trailers.length === 0 ? `${body}\n` : `${body}\n\n${trailers.join("\n")}\n`;
};

/** Subject from the prompt, body from the agent's summary. */
export const turnCommitMessage = (prompt: string, summary: string): string => {
  const subject = commitSubject(prompt);
  const body = truncate(summary.trim(), 2000);
  return body.length > 0 ? `${subject}\n\n${body}` : subject;
};
