import { describe, expect, test } from "bun:test";
import { escape, html, page, raw } from "../src/Html.ts";
import { validateAnthropicKey } from "../src/Pages.ts";
import { SLOT_STALE_MS, takeSlot } from "../src/Slots.ts";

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
    expect(validateAnthropicKey("sk-ant-oat01-abcdefghijklmnopqrstuvwxyz")).toContain("subscription");
    expect(validateAnthropicKey("short")).toBeDefined();
    expect(validateAnthropicKey("sk-ant-api03-abc defghijklmnopqrstuvwxyz")).toBeDefined();
  });
});

describe("concurrency slots", () => {
  const now = Date.now();
  test("grants up to max, idempotently per session", () => {
    let slots: Record<string, number> = {};
    for (const key of ["a", "b", "c"]) {
      const next = takeSlot(slots, key, 3, now);
      expect(next.granted).toBe(true);
      slots = next.slots;
    }
    expect(takeSlot(slots, "d", 3, now).granted).toBe(false);
    expect(takeSlot(slots, "a", 3, now).granted).toBe(true);
  });
  test("reclaims stale slots", () => {
    const slots = { a: now - SLOT_STALE_MS - 1, b: now, c: now };
    const next = takeSlot(slots, "d", 3, now);
    expect(next.granted).toBe(true);
    expect(Object.keys(next.slots).sort()).toEqual(["b", "c", "d"]);
  });
});
