import type { RunnerEvent } from "@sortie/core";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { applyRunnerEvent, type PullRequestRef, type TurnState } from "../src/RunnerEvents.ts";
import { recordingReporter } from "./fixtures.ts";

const empty: TurnState = { prUrl: null, prNumber: null };
const PR: PullRequestRef = { number: 7, url: "https://github.com/acme/app/pull/7" };

const run = (
  events: ReadonlyArray<RunnerEvent>,
  options: { readonly pr?: PullRequestRef; readonly failing?: boolean; readonly state?: TurnState } = {},
) => {
  const { reporter, calls } = recordingReporter(options.failing ? { failing: true } : {});
  const branches: string[] = [];
  const directives: Array<string> = [];
  const costs: number[] = [];
  let state = options.state ?? empty;
  for (const event of events) {
    const applied = Effect.runSync(
      applyRunnerEvent(event, state, {
        reporter,
        ensurePullRequest: (branch) => Effect.sync(() => (branches.push(branch), options.pr)),
      }),
    );
    state = applied.state;
    directives.push(applied.directive._tag);
    if (applied.directive._tag === "TurnCompleted") costs.push(applied.directive.costUsd);
  }
  return { calls, state, branches, directives, costs };
};

describe("RunnerEvent → Reporter", () => {
  test("thoughts and actions map 1:1 (ephemeral flag kept)", () => {
    const { calls, directives } = run([
      { _tag: "Thought", text: "Reading the code", ephemeral: true },
      { _tag: "Action", tool: "Bash", parameter: "bun test" },
      { _tag: "Action", tool: "Edit", parameter: "src/a.ts", result: "ok" },
    ]);
    expect(calls).toEqual([
      { kind: "thought", text: "Reading the code", ephemeral: true },
      { kind: "action", action: "Bash", parameter: "bun test" },
      { kind: "action", action: "Edit", parameter: "src/a.ts", result: "ok" },
    ]);
    expect(directives).toEqual(["Activity", "Activity", "Activity"]);
  });

  test("Hello connects; Heartbeat and NothingToPush are silent", () => {
    const { calls, directives } = run([{ _tag: "Hello", runnerVersion: "1" }, { _tag: "Heartbeat" }, { _tag: "NothingToPush" }]);
    expect(calls).toEqual([]);
    expect(directives).toEqual(["Connected", "Activity", "Activity"]);
  });

  test("Pushed opens the PR, links it, and the turn's answer mentions it", () => {
    const { calls, state, branches, costs } = run(
      [
        { _tag: "Pushed", branch: "agent/eng-42", headSha: "abc", commits: 1, dirty: false },
        { _tag: "TurnCompleted", text: "Fixed the bug.", isError: false, costUsd: 0.5, numTurns: 3 },
      ],
      { pr: PR },
    );
    expect(branches).toEqual(["agent/eng-42"]);
    expect(calls).toEqual([
      { kind: "addLink", link: { label: "Pull request #7", url: PR.url } },
      { kind: "response", markdown: `Fixed the bug.\n\nPull request: ${PR.url}` },
    ]);
    expect(state).toEqual({ prUrl: PR.url, prNumber: 7 });
    expect(costs).toEqual([0.5]);
  });

  test("the PR link is added once across turns", () => {
    const { calls } = run(
      [
        { _tag: "Pushed", branch: "b", headSha: "1", commits: 1, dirty: false },
        { _tag: "TurnCompleted", text: "One.", isError: false, costUsd: 0, numTurns: 1 },
        { _tag: "Pushed", branch: "b", headSha: "2", commits: 1, dirty: false },
        { _tag: "TurnCompleted", text: "Two.", isError: false, costUsd: 0, numTurns: 1 },
      ],
      { pr: PR },
    );
    expect(calls.filter((c) => c.kind === "addLink")).toHaveLength(1);
    expect(calls.filter((c) => c.kind === "response")).toHaveLength(2);
  });

  test("a turn without a push answers plainly", () => {
    const { calls, directives } = run([
      { _tag: "NothingToPush" },
      { _tag: "TurnCompleted", text: "Just a question answered.", isError: false, costUsd: 0.1, numTurns: 1 },
    ]);
    expect(calls).toEqual([{ kind: "response", markdown: "Just a question answered." }]);
    expect(directives).toEqual(["Activity", "TurnCompleted"]);
  });

  test("an errored turn is reported as an error", () => {
    const { calls, directives } = run([{ _tag: "TurnCompleted", text: "Max turns", isError: true, costUsd: 1, numTurns: 200 }]);
    expect(calls).toEqual([{ kind: "error", markdown: "Max turns" }]);
    expect(directives).toEqual(["TurnCompleted"]);
  });

  test("Failed reports an error and asks to terminate", () => {
    const { calls, directives } = run([{ _tag: "Failed", message: "clone failed" }]);
    expect(calls).toEqual([{ kind: "error", markdown: "The sandbox failed: clone failed" }]);
    expect(directives).toEqual(["Terminate"]);
  });

  test("reporter failures never fail the mapping", () => {
    const { calls, directives } = run(
      [
        { _tag: "Thought", text: "x", ephemeral: false },
        { _tag: "TurnCompleted", text: "y", isError: false, costUsd: 0, numTurns: 1 },
      ],
      { failing: true },
    );
    expect(calls).toHaveLength(2);
    expect(directives).toEqual(["Activity", "TurnCompleted"]);
  });

  test("a failed PR lookup still delivers the answer", () => {
    const { calls } = run([
      { _tag: "Pushed", branch: "b", headSha: "1", commits: 1, dirty: false },
      { _tag: "TurnCompleted", text: "Done.", isError: false, costUsd: 0, numTurns: 1 },
    ]);
    expect(calls).toEqual([{ kind: "response", markdown: "Done." }]);
  });
});
