/**
 * Coordination is the platform's job (scheduler, runtime fencing, work target), not prompt coaching. Agent
 * instructions describe their own work and result schema; they must not carry workflow rules that stand in for state
 * machine behaviour, such as asking the owner to dispatch reviewers or reporting tool failures as owner follow-ups.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const COACHING: readonly RegExp[] = [
  /ask (?:the owner|stvya|the requester) to (?:dispatch|start|run|retry|assign)/i,
  /reply here to (?:retry|run)/i,
  /report (?:tool|environment|install) (?:failures?|problems?) as (?:an? )?(?:follow-?ups?|blockers?|questions?)/i,
  /(?:do not|never|don't) open a (?:second|another) pull request/i,
  /(?:dispatch|start|ask for) (?:felix|milo|iris|nora|the reviewers?) (?:yourself|directly)/i,
];

const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (name === "node_modules" || name === "test") return [];
  return statSync(path).isDirectory() ? files(path) : name.endsWith(".md") ? [path] : [];
});

test("agent instructions carry no coordination coaching that the scheduler enforces", () => {
  const offending = files(root).flatMap((path) => {
    const text = readFileSync(path, "utf8");
    return COACHING.filter((pattern) => pattern.test(text)).map((pattern) => `${path.slice(root.length + 1)}: ${pattern.source}`);
  });
  expect(offending).toEqual([]);
});
