import { expect, test } from "bun:test";
import { resultMarkdown } from "../src/ResultText.ts";

test("ordinary Markdown remains the author's text", () => {
  expect(resultMarkdown("**Done**\n\nRead the file.", { summary: "different" })).toBe("**Done**\n\nRead the file.");
  expect(resultMarkdown("{not JSON}", null)).toBe("{not JSON}");
});

test("serialized plans preserve steps, files, risks and questions", () => {
  const plan = { summary: "The plan.", steps: [{ title: "Fix parsing", files: ["src/parser.ts"], risk: "low" }], openQuestions: ["Which format?"] };
  expect(resultMarkdown(JSON.stringify(plan), plan)).toBe("The plan.\n\n### Steps\n\n- Title: Fix parsing\n  Files: - src/parser.ts\n  Risk: low\n\n### Open questions\n\n- Which format?");
});

test("reviews and unfamiliar fields remain readable without losing data", () => {
  const review = { verdict: "changes_requested", findings: [{ file: "a.ts", line: 4, severity: "major", message: "Missing check" }], extra: false };
  const text = resultMarkdown(JSON.stringify(review), null);
  expect(text).toContain("### Verdict\n\nchanges_requested");
  expect(text).toContain("Line: 4\n  Severity: major\n  Message: Missing check");
  expect(text).toContain("### Extra\n\nfalse");
});

test("empty text can use the structured result; empty collections stay out of the message", () => {
  expect(resultMarkdown("", { status: "done", summary: "Done.", testsRun: [], followUps: [] })).toBe("Done.");
});
