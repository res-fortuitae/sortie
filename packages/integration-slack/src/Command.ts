/** `<agent> [repo:owner/name] text`, as typed after `@sortie`, after `/agent` or in a DM. */
import { plainText } from "./Mrkdwn.ts";

export type Command =
  | { readonly _tag: "Run"; readonly agent: string; readonly repository?: string; readonly text: string }
  | { readonly _tag: "Invalid"; readonly message: string };

export const USAGE = "Usage: `@sortie <agent> [repo:owner/name] <what to do>`, with the agent's name as the first word (in a direct message or after `/agent`, leave out `@sortie`).";

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

const agentList = (known: ReadonlyArray<string>) => known.map((name) => `\`${name}\``).join(", ");

/** Words that stop a running session when they are the whole message. */
export const isStop = (text: string): boolean => /^stop[.!]?$/i.test(text.trim());

/** `known` is exact: an unknown name is an error, never a default agent. */
export const parseCommand = (slackText: string, known: ReadonlyArray<string>): Command => {
  const invalid = (message: string): Command => ({ _tag: "Invalid", message });
  const [, first = "", rest = ""] = /^\s*(\S*)\s*([\s\S]*)$/.exec(plainText(slackText)) ?? [];
  const agents = `Agents: ${agentList(known)}.`;
  if (first === "") return invalid(`${USAGE} ${agents}`);
  const agent = first.toLowerCase();
  if (!known.includes(agent)) {
    const shown = first.slice(0, 40).replaceAll("`", "'");
    return invalid(`No agent named \`${shown}\`. ${agents} ${USAGE}`);
  }
  const [, repository, text = ""] = /^(?:repo:(\S*)\s*)?([\s\S]*)$/.exec(rest) ?? [];
  if (repository !== undefined && !REPOSITORY.test(repository)) {
    return invalid("The repository must look like `repo:owner/name`.");
  }
  if (text.trim() === "") return invalid(`Tell \`${agent}\` what to do. ${USAGE}`);
  return { _tag: "Run", agent, text: text.trim(), ...(repository === undefined ? {} : { repository }) };
};
