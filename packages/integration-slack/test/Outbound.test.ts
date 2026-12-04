import { describe, expect, test } from "bun:test";
import { AgentName } from "@sortie/core";
import type { HandoffResult, IntegrationError, Integration, SessionEventBody } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { json } from "./FakeHttp.ts";
import { calls, CONTEXT, event, ok, OWNER, runErr, runOk } from "./Support.ts";
import type { Options } from "./Support.ts";

const handoff: HandoffResult = {
  outcome: "completed",
  agent: AgentName.make("coder"),
  summary: "All done",
  repo: { owner: "acme", name: "app", baseBranch: "main" },
  branch: "agent/x",
  headSha: null,
  commits: 1,
  pushed: true,
  pullRequest: { number: 7, url: "https://github.com/acme/app/pull/7" },
  rescue: null,
  structured: null,
  cost: { usd: 0, turns: 1, estimated: true },
  durationSeconds: 1,
  vms: 1,
  error: null,
};

const deliver = (slack: Integration, body: SessionEventBody, seq?: number): Effect.Effect<void, IntegrationError> =>
  slack.deliver ? slack.deliver(event(body, seq), CONTEXT) : Effect.die("no deliver");
const sent = async (body: SessionEventBody, options?: Options) => (await runOk((slack) => deliver(slack, body), options)).requests;
const thought = (text: string): SessionEventBody => ({ _tag: "Thought", text, ephemeral: false });
const statuses = (requests: Parameters<typeof calls>[0]) => calls(requests, "agents.sessions.setStatus").map((c) => c["status"]);

describe("answers", () => {
  test("a finished turn: status first, the answer, the pull request, no stop button", async () => {
    const requests = await sent({ _tag: "TurnCompleted", text: "**Done** <!channel>", isError: false, handoff });
    expect(requests[0]?.url).toEndWith("agents.sessions.setStatus");
    expect(statuses(requests)).toEqual(["active"]);
    const [answer, pr] = calls(requests, "chat.postMessage");
    expect(answer).toEqual({
      channel: "C1",
      thread_ts: "1700000000.000100",
      text: "*Done* &lt;!channel&gt;",
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(JSON.stringify(pr)).toContain('"url":"https://github.com/acme/app/pull/7"');
    const [progress] = calls(requests, "chat.update");
    expect(progress).toMatchObject({ channel: "C1", ts: "1700000000.000200", parse: "none" });
    expect(JSON.stringify(progress)).not.toContain("sortie_stop");
  });
  test("serialized results use readable text before Slack escaping", async () => {
    const structured = { summary: "Read **README** <safe>.", testsRun: ["Read the file"], followUps: [] };
    const requests = await sent({ _tag: "TurnCompleted", text: JSON.stringify(structured), isError: false, handoff: { ...handoff, structured } });
    const [answer] = calls(requests, "chat.postMessage");
    expect(answer?.["text"]).toContain("Read *README* &lt;safe&gt;.");
    expect(answer?.["text"]).toContain("Tests run");
    expect(answer?.["text"]).not.toContain('"summary"');
  });
  test("a question suspends the session", async () => {
    const requests = await sent({ _tag: "TurnCompleted", text: "Which?", isError: false, handoff: { ...handoff, outcome: "needs_input" } });
    expect(statuses(requests)).toEqual(["suspended"]);
  });
  test("errors, failures and stops end the status too", async () => {
    for (const body of [
      { _tag: "TurnCompleted", text: "boom", isError: true, handoff },
      { _tag: "Failed", handoff: { ...handoff, error: { code: "vm_lost", message: "VM lost" } } },
      { _tag: "Stopped", handoff },
      { _tag: "Completed", handoff },
    ] satisfies ReadonlyArray<SessionEventBody>) {
      expect(statuses(await sent(body))).toEqual(["active"]);
    }
  });
  test("a long answer is split in order", async () => {
    const requests = await sent({ _tag: "Message", text: Array.from({ length: 900 }, (_, i) => `line ${i}`).join("\n") });
    const parts = calls(requests, "chat.postMessage").map((c) => String(c["text"]));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("\n").split("\n")).toHaveLength(900);
  });
  test("a retry after a rate limit continues where it stopped", async () => {
    const long = Array.from({ length: 900 }, (_, i) => `line ${i}`).join("\n");
    let limited = false;
    let posts = 0;
    const { value, requests } = await runOk(
      (slack) =>
        Effect.gen(function* () {
          const first = yield* Effect.flip(deliver(slack, { _tag: "Message", text: long }, 4));
          yield* deliver(slack, { _tag: "Message", text: long }, 4);
          return first;
        }),
      {
        handler: (r) => {
          if (r.url.endsWith("chat.postMessage") && ++posts === 2 && !limited) {
            limited = true;
            return new Response("", { status: 429, headers: { "retry-after": "7" } });
          }
          return ok(r);
        },
      },
    );
    expect(value).toMatchObject({ retryable: true, retryAfterMs: 7_000 });
    const parts = calls(requests, "chat.postMessage").map((c) => c["text"]);
    expect(parts).toHaveLength(new Set(parts).size + 1);
    expect(parts[1]).toBe(parts[2]);
  });
  test("links", async () => {
    const [good] = calls(await sent({ _tag: "Link", label: "Preview <x>", url: "https://x.test/?a=1&b=2" }), "chat.postMessage");
    expect(JSON.stringify(good)).toContain('"url":"https://x.test/?a=1&b=2"');
    expect(good?.["text"]).toBe("Preview &lt;x&gt;");
    const [bad] = calls(await sent({ _tag: "Link", label: "x", url: "javascript:alert(1)" }), "chat.postMessage");
    expect(bad?.["blocks"]).toBeUndefined();
    expect(bad?.["text"]).toContain("`javascript:alert(1)`");
  });
  test("a sign-in link goes to the requester alone", async () => {
    const requests = await sent({ _tag: "AuthRequired", url: "https://sortie.test/settings?t=secret", providerName: "Claude", text: "Connect", userId: "UEVIL" });
    const [dm, note] = calls(requests, "chat.postMessage");
    expect(dm?.["channel"]).toBe(OWNER);
    expect(dm?.["thread_ts"]).toBeUndefined();
    expect(JSON.stringify(dm)).toContain("t=secret");
    expect(note?.["channel"]).toBe("C1");
    expect(JSON.stringify(note)).not.toContain("secret");
    expect(statuses(requests)).toEqual(["suspended"]);
  });
});

describe("progress", () => {
  test("one message, edited at most every three seconds; tool output stays out", async () => {
    const { requests } = await runOk((slack) =>
      Effect.gen(function* () {
        yield* deliver(slack, thought("reading"), 1);
        yield* deliver(slack, thought("too soon"), 2);
        yield* TestClock.adjust("3 seconds");
        yield* deliver(slack, { _tag: "Action", tool: "Bash", parameter: "cat `x`\n<!here>", result: "TOP SECRET" }, 3);
      }),
    );
    const updates = calls(requests, "chat.update");
    expect(updates.map((u) => u["text"])).toEqual(["reading", "`Bash` `cat 'x' &lt;!here&gt;`"]);
    expect(JSON.stringify(updates)).toContain('"action_id":"sortie_stop"');
    expect(JSON.stringify(requests)).not.toContain("TOP SECRET");
    expect(calls(requests, "chat.postMessage")).toEqual([]);
    expect(statuses(requests)).toEqual(["processing"]);
  });
  test("processing is renewed while working, and again after an answer", async () => {
    const { requests } = await runOk((slack) =>
      Effect.gen(function* () {
        yield* deliver(slack, thought("a"), 1);
        yield* TestClock.adjust("11 minutes");
        yield* deliver(slack, thought("b"), 2);
        yield* deliver(slack, { _tag: "TurnCompleted", text: "x", isError: false, handoff }, 3);
        yield* deliver(slack, thought("c"), 4);
      }),
    );
    expect(statuses(requests)).toEqual(["processing", "processing", "active", "processing"]);
  });
});

describe("errors", () => {
  const failure = (handler: NonNullable<Options["handler"]>) =>
    runErr((slack) => deliver(slack, { _tag: "Message", text: "x" }), { handler });
  test("rate limits", async () => {
    expect(await failure(() => new Response("", { status: 429, headers: { "retry-after": "30" } }))).toMatchObject({ retryable: true, retryAfterMs: 30_000 });
    expect(await failure(() => new Response("", { status: 429 }))).toMatchObject({ retryAfterMs: 30_000 });
    expect(await failure(() => json({ ok: false, error: "ratelimited" }))).toMatchObject({ retryable: true, retryAfterMs: 30_000 });
  });
  test("gone, permanent, transient", async () => {
    expect(await failure(() => json({ ok: false, error: "channel_not_found" }))).toMatchObject({ gone: true, retryable: false });
    expect(await failure(() => json({ ok: false, error: "invalid_blocks" }))).toMatchObject({ retryable: false });
    expect(await failure(() => json({ ok: false, error: "internal_error" }))).toMatchObject({ retryable: true });
    expect(await failure(() => new Response("oops", { status: 503 }))).toMatchObject({ retryable: true });
    expect(await failure(() => new Response("<html>"))).toMatchObject({ retryable: true, message: "chat.postMessage: unexpected response" });
    expect(await failure(() => json({ ok: true }))).toMatchObject({ message: "chat.postMessage: unexpected response" });
  });
  test("an unanswered call times out", async () => {
    const error = await runErr(
      (slack) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(deliver(slack, { _tag: "Message", text: "x" }));
          yield* TestClock.adjust("11 seconds");
          return yield* Fiber.join(fiber);
        }),
      { handler: () => new Promise<Response>(() => {}) },
    );
    expect(error).toMatchObject({ retryable: true, message: "chat.postMessage: timed out" });
  });
  test("the status of a finished turn is retried before anything is posted", async () => {
    const { requests } = await runOk((slack) =>
      Effect.flip(deliver(slack, { _tag: "TurnCompleted", text: "x", isError: false, handoff })), {
      handler: (r) => (r.url.endsWith("setStatus") ? new Response("", { status: 429 }) : ok(r)),
    });
    expect(calls(requests, "chat.postMessage")).toEqual([]);
  });
  test("a session that is not a Slack thread", async () => {
    const error = await runErr((slack) => slack.reporter({ ...CONTEXT, externalSessionId: "nope" }).response("x"));
    expect(error).toMatchObject({ retryable: false, gone: true });
  });
});
