import { describe, expect, test } from "bun:test";
import { parseCommand, plainText, split, toMrkdwn, USAGE } from "../src/index.ts";

const known = ["coder", "reviewer"];

describe("command grammar", () => {
  test("agent and text", () => {
    expect(parseCommand(" reviewer  check the diff\nplease ", known)).toEqual({
      _tag: "Run",
      agent: "reviewer",
      text: "check the diff\nplease",
    });
  });
  test("repository", () => {
    expect(parseCommand("Coder repo:acme/app.js fix it", known)).toEqual({
      _tag: "Run",
      agent: "coder",
      repository: "acme/app.js",
      text: "fix it",
    });
    expect(parseCommand("coder repo:acme fix it", known)._tag).toBe("Invalid");
    expect(parseCommand("coder repo:../x/y fix", known)._tag).toBe("Invalid");
  });
  test("unknown agent names the known ones", () => {
    const command = parseCommand("codr fix it", known);
    expect(command).toEqual({ _tag: "Invalid", message: `No agent named \`codr\`. Agents: \`coder\`, \`reviewer\`. ${USAGE}` });
  });
  test("missing parts", () => {
    expect(parseCommand("", known)._tag).toBe("Invalid");
    expect(parseCommand("coder", known)._tag).toBe("Invalid");
    expect(parseCommand("coder repo:a/b", known)._tag).toBe("Invalid");
  });
  test("Slack markup becomes what the human typed", () => {
    expect(plainText("see <https://x.test/a?b=1&amp;c=2|x.test> &lt;div&gt; <@U1>")).toBe(
      "see https://x.test/a?b=1&c=2 <div> <@U1>",
    );
  });
});

describe("mrkdwn", () => {
  test("no mention, channel link or disguised link survives", () => {
    const out = toMrkdwn("<!channel> <!here|x> <@U1> <#C1> <!subteam^S1> <https://evil.test|https://good.test> &lt;!channel&gt;");
    expect(out).not.toMatch(/<[!@#h]/);
    expect(out).toContain("&lt;!channel&gt;");
    expect(out).toContain("&amp;lt;!channel");
    // Nor when smuggled through link syntax, headings, quotes or code.
    expect(toMrkdwn("[<!channel>](https://x.test)")).toBe("<https://x.test|&lt;!channel&gt;>");
    expect(toMrkdwn("[a](https://x.test|<!channel>)")).not.toContain("<!");
    expect(toMrkdwn("[a](!channel)")).toBe("[a](!channel)");
    expect(toMrkdwn("# <!here>\n> <!here>\n`<!here>`\n```\n<!here>\n```")).not.toContain("<!");
  });
  test("formatting", () => {
    expect(toMrkdwn("## Title\n\n**bold** ~~old~~ `a ** b`\n* item\n> quote\n[PR](https://x.test/1)")).toBe(
      "*Title*\n\n*bold* ~old~ `a ** b`\n- item\n>quote\n<https://x.test/1|PR>",
    );
  });
  test("code blocks are left alone, the language is dropped, hidden comments go", () => {
    expect(toMrkdwn("```ts\n# a **b**\n```\n<!-- hidden -->")).toBe("```\n# a **b**\n```");
  });
  test("a one-line fence keeps its content", () => {
    expect(toMrkdwn("```x```")).toContain("x");
  });
});

describe("split", () => {
  test("short and empty text", () => {
    expect(split("hello")).toEqual(["hello"]);
    expect(split("  \n ")).toEqual([]);
  });
  test("splits at lines and keeps code blocks closed", () => {
    const text = ["before", "```", ...Array.from({ length: 40 }, (_, i) => `line ${i}`), "```", "after"].join("\n");
    const parts = split(text, 100, 100);
    expect(parts.length).toBeGreaterThan(3);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(100);
      expect((part.match(/```/g) ?? []).length % 2).toBe(0);
    }
    const lines = parts.flatMap((part) => part.split("\n")).filter((line) => line.startsWith("line"));
    expect(lines).toEqual(Array.from({ length: 40 }, (_, i) => `line ${i}`));
  });
  test("never cuts an entity, a link or a surrogate pair", () => {
    for (const unit of ["&amp;", "<https://x.test/a|label>", "😀"]) {
      for (let max = 60; max < 90; max++) {
        const parts = split(unit.repeat(40), max, 1000);
        expect(parts.join("")).toBe(unit.repeat(40));
        for (const part of parts) expect(part.length % unit.length).toBe(0);
      }
    }
  });
  test("too much is cut off with a note", () => {
    const parts = split("word ".repeat(20_000));
    expect(parts).toHaveLength(10);
    expect(parts.at(-1)).toContain("cut off");
  });
});
