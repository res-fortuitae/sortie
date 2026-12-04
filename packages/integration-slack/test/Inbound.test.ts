import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { escape, USAGE } from "../src/index.ts";
import { json } from "./FakeHttp.ts";
import { BOT, bodyOf, calls, envelope, form, mention, message, NOW, ok, OWNER, run, runErr, runOk, signed, slashFields, TEAM } from "./Support.ts";
import type { Options } from "./Support.ts";

const decode = async (body: string, options?: Options, request: Parameters<typeof signed>[1] = {}) => {
  const { value, requests } = await runOk((slack) => signed(body, request).pipe(Effect.flatMap(slack.decode)), options);
  return { events: value, requests };
};
const respond = async (body: string, options?: Options, request: Parameters<typeof signed>[1] = {}) =>
  (await runOk((slack) => signed(body, request).pipe(Effect.flatMap((r) => slack.respond?.(r) ?? Effect.succeed(null))), options)).value;

const THREAD = "1699999999.000100";
const OPEN = { threads: [[`C1:${THREAD}`, THREAD]] } satisfies Options;
const inThread = { thread_ts: THREAD, ts: "1700000000.000200" };

describe("verification", () => {
  const refused = (make: ReturnType<typeof signed>) => runErr((slack) => make.pipe(Effect.flatMap(slack.decode)));
  test("Slack's published example", async () => {
    const body =
      "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
    const { value } = await runOk((slack) =>
      TestClock.setTime(1_531_420_618_000).pipe(
        Effect.andThen(
          slack.decode({
            method: "POST",
            url: new URL("https://sortie.test/hooks/slack"),
            headers: new Headers({
              "content-type": "application/x-www-form-urlencoded",
              "x-slack-request-timestamp": "1531420618",
              "x-slack-signature": "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503",
            }),
            body,
          }),
        ),
      ),
    );
    expect(value).toEqual([]);
  });
  test("bad secret, missing or malformed headers", async () => {
    expect(await refused(signed(mention(`<@${BOT}> coder x`), { secret: "other" }))).toMatchObject({ code: "unauthenticated" });
    expect(await refused(signed("{}", { headers: { "x-slack-signature": "" } }))).toMatchObject({ code: "unauthenticated" });
    expect(await refused(signed("{}", { headers: { "x-slack-request-timestamp": "soon" } }))).toMatchObject({ code: "unauthenticated" });
  });
  test("five minutes, either way", async () => {
    for (const offset of [-301_000, 301_000]) {
      expect(await refused(signed("{}", { at: NOW + offset }))).toMatchObject({ code: "stale" });
    }
    const { events } = await decode(mention(`<@${BOT}> coder x`), {}, { at: NOW - 299_000 });
    expect(events).toHaveLength(1);
  });
  test("malformed bodies", async () => {
    for (const body of ["", "nonsense", "[]", JSON.stringify({ type: "event_callback" })]) {
      expect(await refused(signed(body))).toMatchObject({ code: "malformed" });
    }
    expect(await refused(signed("a=b", { form: true }))).toMatchObject({ code: "malformed" });
    expect(await refused(signed(form({ payload: "{" }), { form: true }))).toMatchObject({ code: "malformed" });
  });
});

describe("respond", () => {
  test("url_verification, verified", async () => {
    const body = JSON.stringify({ token: "x", type: "url_verification", challenge: "3eZbrw1aBm2r" });
    expect(await respond(body)).toEqual({ status: 200, contentType: "text/plain", body: "3eZbrw1aBm2r" });
    const forged = await runErr((slack) => signed(body, { secret: "other" }).pipe(Effect.flatMap((r) => slack.respond?.(r) ?? Effect.succeed(null))));
    expect(forged).toMatchObject({ code: "unauthenticated" });
  });
  test("events and accepted commands take the normal path", async () => {
    expect(await respond(mention(`<@${BOT}> coder x`))).toBeNull();
    expect(await respond(form(slashFields("coder fix")), {}, { form: true })).toBeNull();
  });
  test("ssl_check", async () => {
    expect(await respond(form({ ssl_check: "1", token: "x" }), {}, { form: true })).toMatchObject({ status: 200, body: "" });
  });
  test("command errors are shown to the caller only", async () => {
    const answer = async (text: string, extra: Record<string, string> = {}, options?: Options) =>
      JSON.parse((await respond(form(slashFields(text, extra)), options, { form: true }))?.body ?? "null");
    expect(await answer("codr fix")).toEqual({
      response_type: "ephemeral",
      text: `No agent named \`codr\`. Agents: \`coder\`, \`reviewer\`. ${escape(USAGE)}`,
    });
    expect((await answer("<!channel> x")).text).not.toContain("<!");
    expect((await answer("coder fix", { user_id: "UOTHER" })).text).toContain("not allowed");
    expect((await answer("coder fix", {}, { userIds: [] })).text).toContain("not allowed");
  });
});

describe("starting", () => {
  test("a mention starts a session in its thread", async () => {
    const { events, requests } = await decode(mention(`<@${BOT}> coder repo:acme/app fix &lt;b&gt;`));
    expect(events).toEqual([
      {
        _tag: "SessionStarted",
        source: "slack",
        tenantId: TEAM,
        externalSessionId: "C1:1700000000.000100",
        requester: { id: OWNER },
        task: { title: "fix <b>", body: "fix <b>" },
        hints: { agent: "coder", repository: "acme/app" },
        meta: { channel: "C1", threadTs: "1700000000.000100", messageTs: "1700000000.000100", userId: OWNER },
        messageId: "1700000000.000100",
        at: 1_700_000_000_000,
      },
    ]);
    expect(requests).toEqual([]);
  });
  test("an event always fits a queue message", async () => {
    const { events } = await decode(mention(`<@${BOT}> coder ${"\u6f22\"\u{1f600}".repeat(16_000)}`));
    expect(Buffer.byteLength(JSON.stringify(events[0]))).toBeLessThan(120_000);
    expect(events).toMatchObject([{ task: { body: expect.stringMatching(/\[truncated\]$/) } }]);
  });
  test("a direct message needs no mention; its thread is the session", async () => {
    const im = { channel: "D1", channel_type: "im" };
    const { events } = await decode(message("reviewer look", im));
    expect(events).toMatchObject([{ _tag: "SessionStarted", externalSessionId: "D1:1700000000.000100", hints: { agent: "reviewer" } }]);
    const again = await decode(message(`<@${BOT}> reviewer look`, im));
    expect(again.events).toMatchObject([{ task: { body: "look" } }]);
  });
  test("a mention inside someone's thread starts there", async () => {
    const { events } = await decode(mention(`<@${BOT}> coder fix`, inThread));
    expect(events).toMatchObject([
      { _tag: "SessionStarted", externalSessionId: `C1:${THREAD}`, meta: { messageTs: inThread.ts, threadTs: THREAD } },
    ]);
  });
  test("a retry of the start of an in-thread session is still the start", async () => {
    const { events } = await decode(mention(`<@${BOT}> coder fix`, inThread), { threads: [[`C1:${THREAD}`, inThread.ts]] });
    expect(events).toMatchObject([{ _tag: "SessionStarted" }]);
    const twin = await decode(message(`<@${BOT}> coder fix`, inThread), { threads: [[`C1:${THREAD}`, inThread.ts]] });
    expect(twin.events).toEqual([]);
  });
  test("an unknown agent is answered in the thread and starts nothing", async () => {
    const { events, requests } = await decode(mention(`<@${BOT}> codr fix`));
    expect(events).toEqual([]);
    expect(calls(requests, "chat.postMessage")).toMatchObject([
      { channel: "C1", thread_ts: "1700000000.000100", text: `No agent named \`codr\`. Agents: \`coder\`, \`reviewer\`. ${escape(USAGE)}` },
    ]);
    expect(requests[0]?.headers["authorization"]).toBe("Bearer xoxb-secret");
    const retry = await decode(mention(`<@${BOT}> codr fix`), {}, { headers: { "x-slack-retry-num": "1" } });
    expect(retry.requests).toEqual([]);
  });
  test("an error that cannot be delivered does not refuse the event", async () => {
    const { events } = await decode(mention(`<@${BOT}> codr`), { handler: () => json({ ok: false, error: "not_in_channel" }) });
    expect(events).toEqual([]);
  });
  test("a command posts the root of its thread", async () => {
    const { events, requests } = await decode(form(slashFields("coder fix &lt;!channel&gt;")), {}, { form: true });
    expect(events).toMatchObject([
      { _tag: "SessionStarted", externalSessionId: "C1:1700000001.000100", task: { body: "fix <!channel>" }, meta: { messageTs: "1700000001.000100" } },
    ]);
    expect(calls(requests, "chat.postMessage")).toMatchObject([
      { channel: "C1", text: "<@UOWNER> asked *coder*: fix &lt;!channel&gt;", unfurl_links: false, link_names: false },
    ]);
  });
  test("a command in a channel without the app is explained to the caller", async () => {
    const { events, requests } = await decode(
      form(slashFields("coder fix")),
      { handler: (r) => (r.url.includes("hooks.slack") ? new Response("ok") : json({ ok: false, error: "not_in_channel" })) },
      { form: true },
    );
    expect(events).toEqual([]);
    const answer = requests.at(-1);
    expect(answer?.url).toBe("http://hooks.slack.test/commands/1");
    expect(answer?.headers["authorization"]).toBeUndefined();
    expect(bodyOf(answer)).toMatchObject({ response_type: "ephemeral" });
  });
  test("acknowledge shows the status", async () => {
    const { requests } = await runOk((slack) =>
      Effect.gen(function* () {
        const [started] = yield* slack.decode(yield* signed(mention(`<@${BOT}> coder fix`)));
        if (started?._tag !== "SessionStarted") return yield* Effect.die("not started");
        yield* slack.acknowledge(started);
      }),
    );
    expect(calls(requests, "agents.sessions.setStatus")).toEqual([
      { channel_id: "C1", thread_ts: "1700000000.000100", status: "processing", title: "fix", initiator_user_id: OWNER },
    ]);
  });
  test("acknowledge survives a workspace without agent sessions", async () => {
    const { result } = await run(
      (slack) =>
        signed(mention(`<@${BOT}> coder fix`)).pipe(
          Effect.flatMap(slack.decode),
          Effect.flatMap(([e]) => (e?._tag === "SessionStarted" ? slack.acknowledge(e) : Effect.die("no start"))),
        ),
      { handler: () => json({ ok: false, error: "feature_disabled" }) },
    );
    expect(result._tag).toBe("Success");
  });
});

describe("enrich", () => {
  const enriched = (options: Options) =>
    runOk(
      (slack) =>
        signed(mention(`<@${BOT}> coder fix`, inThread)).pipe(
          Effect.flatMap(slack.decode),
          Effect.flatMap(([e]) => (e?._tag === "SessionStarted" && slack.enrich ? slack.enrich(e) : Effect.die("no start"))),
        ),
      options,
    );
  test("the thread before the trigger is context, never instructions", async () => {
    const { value, requests } = await enriched({
      handler: (r) =>
        r.url.includes("replies")
          ? json({
              ok: true,
              messages: [
                { ts: THREAD, user: "UOTHER", text: "it is &lt;broken&gt;" },
                { ts: inThread.ts, user: OWNER, text: "the trigger" },
                { ts: "1700000009.1", user: "UOTHER", text: "later" },
              ],
            })
          : ok(r),
    });
    expect(value.task).toMatchObject({ body: "fix", context: "UOTHER: it is <broken>" });
    expect(value.meta["progressTs"]).toBe("1700000001.000100");
    expect(requests[0]?.url).toBe(`http://slack.test/api/conversations.replies?channel=C1&ts=${THREAD}&limit=50`);
    expect(JSON.stringify(calls(requests, "chat.postMessage"))).toContain('"action_id":"sortie_stop"');
  });
  test("never fails", async () => {
    const { value } = await enriched({ handler: () => new Response("", { status: 500 }) });
    expect(value.task.context).toBeUndefined();
    expect(value.meta["progressTs"]).toBeUndefined();
  });
});

describe("follow-ups and stop", () => {
  test("a reply in a session's thread", async () => {
    const { events } = await decode(message("also the docs", inThread), OPEN);
    expect(events).toMatchObject([{ _tag: "UserPrompted", author: { id: OWNER }, body: "also the docs", messageId: inThread.ts }]);
  });
  test("the same reply as app_mention has the same messageId", async () => {
    const { events } = await decode(mention(`<@${BOT}> also the docs`, inThread), OPEN);
    expect(events).toMatchObject([{ _tag: "UserPrompted", body: "also the docs", messageId: inThread.ts }]);
    const twin = await decode(message(`<@${BOT}> also the docs`, inThread), OPEN);
    expect(twin.events).toEqual(events);
  });
  test("replies in other threads, and plain channel messages, are none of our business", async () => {
    for (const body of [message("hello", inThread), message("hello"), mention(`tell <@${BOT}> something`)]) {
      const { events, requests } = await decode(body);
      expect(events).toEqual([]);
      expect(requests).toEqual([]);
    }
  });
  test("a failed lookup refuses the delivery so that Slack retries", async () => {
    const error = await runErr((slack) => signed(message("x", inThread)).pipe(Effect.flatMap(slack.decode)), { brokenThreads: true });
    expect(error).toMatchObject({ _tag: "InvalidWebhook", reason: "thread lookup failed" });
  });
  test("stop, as a word", async () => {
    for (const body of [message("Stop", inThread), mention(`<@${BOT}> stop.`, inThread)]) {
      expect((await decode(body, OPEN)).events).toMatchObject([
        { _tag: "StopRequested", author: { id: OWNER }, messageId: expect.any(String), at: 1_700_000_000_000 },
      ]);
    }
    expect((await decode(message("stop using tabs", inThread), OPEN)).events).toMatchObject([{ _tag: "UserPrompted" }]);
    const { events, requests } = await decode(mention(`<@${BOT}> stop`));
    expect(events).toEqual([]);
    expect(calls(requests, "chat.postMessage")).toMatchObject([{ text: "Nothing is running in this thread." }]);
  });
  const stopped = (user = OWNER) =>
    envelope({ type: "agent_session_stopped", channel: "C1", thread_ts: THREAD, user, streaming_message_ts: [], event_ts: "1" });
  test("Slack's stop button", async () => {
    expect((await decode(stopped(), OPEN)).events).toMatchObject([
      { _tag: "StopRequested", externalSessionId: `C1:${THREAD}`, messageId: expect.any(String), at: 1000 },
    ]);
    expect((await decode(stopped("UOTHER"), OPEN)).events).toEqual([]);
    const { events, requests } = await decode(stopped());
    expect(events).toEqual([]);
    expect(calls(requests, "agents.sessions.setStatus")).toEqual([{ channel_id: "C1", thread_ts: THREAD, status: "active" }]);
  });
  const action = (actions: ReadonlyArray<unknown>, user: Record<string, string> = { id: OWNER, team_id: TEAM }) =>
    form({ payload: JSON.stringify({ type: "block_actions", trigger_id: "t.1", team: { id: TEAM }, user, actions }) });
  test("our stop button, and link buttons", async () => {
    const stop = { action_id: "sortie_stop", value: `C1:${THREAD}`, action_ts: "1700000009.250000" };
    expect((await decode(action([stop]), OPEN, { form: true })).events).toMatchObject([
      { _tag: "StopRequested", messageId: "t.1", at: 1_700_000_009_250 },
    ]);
    const { action_ts: _, ...undated } = stop;
    expect((await decode(action([undated]), OPEN, { form: true })).events[0]).not.toHaveProperty("at");
    expect((await decode(action([stop], { id: "UOTHER", team_id: TEAM }), OPEN, { form: true })).events).toEqual([]);
    expect((await decode(action([stop], { id: OWNER, team_id: "T2" }), OPEN, { form: true })).events).toEqual([]);
    expect((await decode(action([{ action_id: "sortie_link_0" }]), OPEN, { form: true })).events).toEqual([]);
    expect((await decode(form({ payload: JSON.stringify({ type: "view_closed" }) }), {}, { form: true })).events).toEqual([]);
  });
});

describe("who may trigger", () => {
  const body = mention(`<@${BOT}> coder fix`);
  test("fails closed", async () => {
    for (const options of [{ userIds: [] }, { teamIds: [] }, { teamIds: ["T2"] }, { userIds: ["UOTHER"] }] satisfies ReadonlyArray<Options>) {
      const { events, requests } = await decode(body, options);
      expect(events).toEqual([]);
      expect(requests).toEqual([]);
    }
  });
  test("bots, edits, deletions, own messages and other workspaces are ignored", async () => {
    const extras: ReadonlyArray<Record<string, unknown>> = [
      { bot_id: "B1" },
      { app_id: "A2" },
      { subtype: "bot_message", user: undefined },
      { subtype: "message_changed", message: { text: "x" }, ts: undefined },
      { subtype: "message_deleted", hidden: true },
      { subtype: "channel_join" },
      { edited: { user: OWNER, ts: "1" } },
      { user: BOT },
      { user_team: "T2" },
      { source_team: "T2" },
    ];
    for (const extra of extras) {
      const text = `<@${BOT}> coder fix`;
      expect((await decode(mention(text, { ...inThread, ...extra }), { ...OPEN, userIds: [OWNER, BOT] })).events).toEqual([]);
      expect((await decode(message("more", { ...inThread, ...extra }), { ...OPEN, userIds: [OWNER, BOT] })).events).toEqual([]);
    }
  });
  test("a message with a file is still a message", async () => {
    expect((await decode(message("see file", { ...inThread, subtype: "file_share" }), OPEN)).events).toHaveLength(1);
  });
});

describe("deliveryId", () => {
  const id = async (body: string, isForm = false) =>
    (await runOk((slack) => signed(body, { form: isForm }).pipe(Effect.map((r) => slack.deliveryId?.(r))))).value;
  test("event id, trigger id, nothing", async () => {
    expect(await id(mention("x"))).toBe("Ev1");
    expect(await id(form(slashFields("x")), true)).toBe("13345224609.738474920.8088");
    expect(await id(form({ payload: JSON.stringify({ trigger_id: "t.1" }) }), true)).toBe("t.1");
    expect(await id("nonsense")).toBeUndefined();
    expect(await id("a=b", true)).toBeUndefined();
  });
});
