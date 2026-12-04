/** Between Markdown and Slack's mrkdwn. Everything an agent wrote passes through here. */

/** Slack's advice is about 4,000 characters per message; some room for closing a fence. */
export const MAX_MESSAGE_CHARS = 3_900;
/** More than this is cut off with a note. */
export const MAX_MESSAGES = 10;

/** With these escaped no `<!channel>`, `<@U…>`, `<#C…>` or disguised link can be formed. */
export const escape = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const unescape = (text: string): string =>
  text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/** What the human meant: links as URLs, entities as characters; mentions keep their ids. */
export const plainText = (slackText: string): string =>
  unescape(slackText.replace(/<((?:https?|mailto):[^|>\s]+)(?:\|[^>]*)?>/g, "$1"));

/** A single line of at most `max` characters, unescaped. */
export const oneLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(line);
  return chars.length <= max ? line : `${chars.slice(0, max - 1).join("")}…`;
};

/** Markup inside inline code would end it. */
export const code = (text: string): string => `\`${escape(text.replaceAll("`", "'"))}\``;

const inline = (escaped: string): string =>
  escaped
    .replace(/!?\[([^\]\n]+)\]\((https?:\/\/[^\s()|<>]+)\)/g, (_, label: string, url: string) => `<${url}|${label.replaceAll("|", "/")}>`)
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "*$1*")
    .replace(/~~(?=\S)([^\n]*?\S)~~/g, "~$1~");

const line = (escaped: string): string => {
  const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(escaped);
  if (heading?.[1]) return `*${inline(heading[1]).replaceAll("*", "")}*`;
  const quote = /^((?:&gt;\s?)+)(.*)$/.exec(escaped);
  if (quote) return `>${inline(quote[2] ?? "")}`;
  // Code spans are left alone.
  return escaped
    .replace(/^(\s*)[*+]\s+/, "$1- ")
    .split(/(`[^`]*`)/)
    .map((part, index) => (index % 2 === 1 ? part : inline(part)))
    .join("");
};

const isFence = (text: string) => /^\s*```[^`]*$/.test(text);

/** CommonMark (what agents write) to mrkdwn. */
export const toMrkdwn = (markdown: string): string => {
  let fenced = false;
  return escape(markdown.replace(/<!--[\s\S]*?-->/g, ""))
    .split("\n")
    .map((text) => {
      if (isFence(text)) {
        fenced = !fenced;
        return "```";
      }
      return fenced ? text : line(text);
    })
    .join("\n")
    .trim();
};

/** Where to cut `text` so that the head has at most `max` characters and no entity, link or pair is split. */
const cutAt = (text: string, max: number): number => {
  const space = text.lastIndexOf(" ", max);
  const preferred = space > max / 2 ? space : max;
  const head = text.slice(0, preferred);
  const entity = /&[a-z]{0,3}$/.exec(head);
  const link = head.lastIndexOf("<");
  if (link > 0 && head.indexOf(">", link) === -1) return link;
  if (entity && entity.index > 0) return entity.index;
  return /[\uD800-\uDBFF]$/.test(head) ? preferred - 1 : preferred;
};

const pieces = (text: string, max: number): ReadonlyArray<string> => {
  const result: Array<string> = [];
  let rest = text;
  while (rest.length > max) {
    const at = cutAt(rest, max);
    result.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return [...result, rest];
};

/** Split mrkdwn into messages; a code block that spans two messages is closed and reopened. */
export const split = (
  mrkdwn: string,
  max: number = MAX_MESSAGE_CHARS,
  maxMessages: number = MAX_MESSAGES,
): ReadonlyArray<string> => {
  const FENCE = "```";
  const room = max - 2 * (FENCE.length + 1);
  const messages: Array<string> = [];
  let current = "";
  let fenced = false;
  const flush = () => {
    if (current.trim() !== "" && current !== FENCE) messages.push(fenced ? `${current}\n${FENCE}` : current);
    current = fenced ? FENCE : "";
  };
  for (const whole of mrkdwn.split("\n")) {
    for (const [index, part] of pieces(whole, room - FENCE.length - 1).entries()) {
      if (current !== "" && (index > 0 || current.length + 1 + part.length > room)) flush();
      current = current === "" ? part : `${current}\n${part}`;
      if (isFence(part)) fenced = !fenced;
    }
  }
  flush();
  return messages.length <= maxMessages
    ? messages
    : [...messages.slice(0, maxMessages - 1), "_The rest is too long for Slack and was cut off._"];
};
