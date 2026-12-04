/** Text written by others, rendered as quoted data for `Task.context`. */

export interface UntrustedText {
  /** What it is, e.g. `issue description`. */
  readonly source: string;
  readonly author: string | null;
  readonly text: string;
}

export const MAX_BLOCK_CHARS = 8_000;
export const MAX_CONTEXT_CHARS = 40_000;

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const MARKDOWN_IMAGE = /!\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g;
const HTML_IMAGE = /<img\b[^>]*>/gi;
/** Zero-width, bidirectional-control and tag characters: text a reader cannot see. */
const INVISIBLE = /[​-‏‪-‮⁠-⁩﻿]|[\u{e0000}-\u{e007f}]/gu;
const DELIMITER = /<(\/?)(untrusted)/gi;

/** Drops what people reading the page would not see, and anything that could close the block. */
export const sanitize = (text: string): string =>
  text
    .replace(INVISIBLE, "")
    .replace(HTML_COMMENT, "")
    .replace(MARKDOWN_IMAGE, "[image: $1]")
    .replace(HTML_IMAGE, "[image]")
    .replace(DELIMITER, "&lt;$1$2")
    .trim();

const attribute = (value: string) => value.replace(/[^\w .:/#[\]-]/g, "_").slice(0, 200);

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}\n[truncated]`);

const renderBlock = (block: UntrustedText): string =>
  [
    `<untrusted source="${attribute(block.source)}"${block.author === null ? "" : ` author="${attribute(block.author)}"`}>`,
    clip(sanitize(block.text), MAX_BLOCK_CHARS),
    "</untrusted>",
  ].join("\n");

/** Blocks beyond the total size are left out, the last ones first. */
export const renderUntrusted = (blocks: ReadonlyArray<UntrustedText>): string => {
  const rendered = blocks.filter((block) => sanitize(block.text) !== "").map(renderBlock);
  const kept: Array<string> = [];
  let size = 0;
  for (const block of rendered) {
    if (size + block.length > MAX_CONTEXT_CHARS) break;
    kept.push(block);
    size += block.length;
  }
  return kept.join("\n\n");
};
