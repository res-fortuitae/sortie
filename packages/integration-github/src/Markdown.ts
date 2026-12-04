/** Agent output made safe to post: no pings, no hidden comments (markers are ours alone). */

/** GitHub rejects bodies over 65536 characters. */
export const MAX_BODY_CHARS = 60_000;

const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)/;
const MENTION = /(^|[^\w`/@.])@(?=[A-Za-z0-9])/g;

export const safeMarkdown = (text: string): string => {
  const safe = text
    .replace(/<!--/g, "&lt;!--")
    .split(CODE)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(MENTION, "$1@​")))
    .join("");
  return safe.length <= MAX_BODY_CHARS ? safe : `${safe.slice(0, MAX_BODY_CHARS)}\n\n_Truncated._`;
};

/** One line of plain text for a status row. */
export const oneLine = (text: string, max = 160): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
};

/** One line, shown literally. */
export const inlineCode = (text: string, max = 120): string => `\`${oneLine(text, max).replace(/`/g, "'")}\``;

const linkText = (text: string) => oneLine(text, 80).replace(/[[\]]/g, "");

export const link = (label: string, url: string): string =>
  /^https?:\/\/[^\s()<>]+$/.test(url) ? `[${safeMarkdown(linkText(label))}](${url})` : safeMarkdown(linkText(label));
