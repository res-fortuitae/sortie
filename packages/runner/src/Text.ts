export const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;

export const tail = (text: string, max: number): string =>
  text.length <= max ? text : `…${text.slice(text.length - max + 1)}`;

/** Quote text as data: the block cannot be closed from inside. */
export const quoteBlock = (tag: string, text: string): string =>
  `<${tag}>\n${text.replaceAll(new RegExp(`<(/?)\\s*${tag}`, "gi"), `&lt;$1${tag}`)}\n</${tag}>`;
