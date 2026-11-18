/**
 * Tiny server-side HTML helpers. Every dynamic value goes through `escape`;
 * `html` is a tagged template that escapes interpolations unless they are
 * already-rendered `SafeHtml`.
 */

export interface SafeHtml {
  readonly __html: string;
}

export const raw = (value: string): SafeHtml => ({ __html: value });

export const escape = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

type Interpolation = string | number | SafeHtml | ReadonlyArray<SafeHtml> | undefined | null | false;

const render = (value: Interpolation): string => {
  if (value === undefined || value === null || value === false) return "";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return escape(value);
  if (Array.isArray(value)) return value.map((v: SafeHtml) => v.__html).join("");
  return (value as SafeHtml).__html;
};

export const html = (strings: TemplateStringsArray, ...values: ReadonlyArray<Interpolation>): SafeHtml => {
  let out = strings[0] ?? "";
  values.forEach((value, i) => {
    out += render(value) + (strings[i + 1] ?? "");
  });
  return raw(out);
};

export const page = (title: string, body: SafeHtml): string =>
  html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; color: #1d1d1f; }
  h1 { font-size: 1.4rem; }
  form { margin: 1.25rem 0; padding: 1rem; border: 1px solid #ddd; border-radius: 8px; }
  input[type=password], input[type=text] { width: 100%; padding: .5rem; margin: .5rem 0; box-sizing: border-box; }
  button, .button { padding: .5rem 1rem; border-radius: 6px; border: 1px solid #333; background: #111; color: #fff; text-decoration: none; display: inline-block; cursor: pointer; }
  button.secondary { background: #fff; color: #111; }
  .muted { color: #666; }
  .ok { color: #137333; }
  .err { color: #b3261e; }
</style>
</head>
<body>
<h1>${title}</h1>
${body}
</body>
</html>`.__html;
