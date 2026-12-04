import { describe, expect, test } from "bun:test";
import { escape, html, page, raw } from "../src/Html.ts";
import { validateAnthropicKey } from "../src/Pages.ts";

describe("html escaping", () => {
  test("escapes interpolations, keeps SafeHtml", () => {
    const evil = `<script>alert("x")</script>'&`;
    expect(escape(evil)).toBe("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&amp;");
    expect(html`<p>${evil}</p>${raw("<br/>")}`.__html).toBe(`<p>${escape(evil)}</p><br/>`);
    expect(page(`<t>`, html`ok`)).toContain("<title>&lt;t&gt;</title>");
  });
});

describe("Anthropic key validation", () => {
  test("accepts API keys, refuses subscription tokens and junk", () => {
    expect(validateAnthropicKey("sk-ant-api03-abcdefghijklmnopqrstuvwxyz")).toBeUndefined();
    expect(validateAnthropicKey("sk-ant-oat01-abcdefghijklmnopqrstuvwxyz")).toContain("/admin");
    expect(validateAnthropicKey("short")).toBeDefined();
    expect(validateAnthropicKey("sk-ant-api03-abc defghijklmnopqrstuvwxyz")).toBeDefined();
  });
});
