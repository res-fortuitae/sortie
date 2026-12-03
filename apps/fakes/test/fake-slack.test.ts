import { afterAll, beforeEach, expect, test } from "bun:test";
import { signSlackRequest, sendSlackRequest, slackCommand, slackEvent } from "../src/fake-slack-webhook.ts";
import { startFakeSlack } from "../src/fake-slack.ts";

const slack = startFakeSlack({ port: 0, hostname: "127.0.0.1", publicHost: "127.0.0.1" });
afterAll(() => slack.stop());
beforeEach(() => fetch(`${slack.url}/__fake/reset`, { method: "POST" }));

const post = async (path: string, body: unknown, token: string | null = "xoxb-test") => {
  const response = await fetch(`${slack.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { response, body: (await response.json()) as Record<string, unknown> };
};
const get = async (path: string) =>
  (await (await fetch(`${slack.url}${path}`, { headers: { authorization: "Bearer xoxb-test" } })).json()) as Record<string, unknown>;

test("messages, edits and threads", async () => {
  const root = await post("/__fake/messages", { channel: "C1", user: "U1", text: "broken" });
  const reply = await post("/api/chat.postMessage", { channel: "C1", thread_ts: root.body["ts"], text: "on it" });
  expect(reply.body).toMatchObject({ ok: true, channel: "C1" });
  expect((await post("/api/chat.update", { channel: "C1", ts: reply.body["ts"], text: "done" })).body["ok"]).toBe(true);
  expect((await post("/api/chat.update", { channel: "C1", ts: root.body["ts"], text: "x" })).body["error"]).toBe("cant_update_message");
  expect(await get(`/api/conversations.replies?channel=C1&ts=${root.body["ts"]}`)).toMatchObject({
    ok: true,
    messages: [{ user: "U1", text: "broken" }, { bot_id: "B_FAKE", text: "done" }],
  });
});

test("statuses", async () => {
  const body = { channel_id: "C1", thread_ts: "1.1", status: "processing" };
  expect((await post("/api/agents.sessions.setStatus", body)).body).toMatchObject({ ok: true, agent_status: "processing" });
  expect((await post("/api/agents.sessions.setStatus", { ...body, status: "busy" })).body["error"]).toBe("invalid_arguments");
  expect(await get("/__fake/statuses")).toEqual({ "C1:1.1": "processing" });
});

test("errors and rate limits", async () => {
  const message = { channel: "C1", text: "x" };
  expect((await post("/api/chat.postMessage", message, null)).body["error"]).toBe("not_authed");
  expect((await post("/api/chat.postMessage", message, "xoxp-user")).body["error"]).toBe("invalid_auth");
  expect((await post("/api/chat.postMessage", { channel: "C1" })).body["error"]).toBe("no_text");
  expect((await post("/api/nope", {})).body["error"]).toBe("unknown_method");
  await post("/__fake/fail", { method: "chat.postMessage", retryAfter: 3 });
  const limited = await post("/api/chat.postMessage", message);
  expect(limited.response.status).toBe(429);
  expect(limited.response.headers.get("retry-after")).toBe("3");
  expect((await post("/api/chat.postMessage", message)).body["ok"]).toBe(true);
});

test("response urls", async () => {
  await fetch(`${slack.url}/commands/c1`, { method: "POST", body: JSON.stringify({ text: "no" }) });
  expect(slack.state.responses).toEqual([{ id: "c1", body: { text: "no" } }]);
});

test("signatures match Slack's published example", async () => {
  const headers = await signSlackRequest(
    "8f742231b10e8888abcd99yyyzzz85a5",
    {
      contentType: "application/x-www-form-urlencoded",
      body: "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c",
    },
    1_531_420_618,
  );
  expect(headers["x-slack-signature"]).toBe("v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503");
});

test("sends events and commands", async () => {
  const received: Array<{ readonly headers: Headers; readonly body: string }> = [];
  const app = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      received.push({ headers: request.headers, body: await request.text() });
      return new Response("");
    },
  });
  const url = `http://127.0.0.1:${app.port}/hooks/slack`;
  const request = slackEvent({ type: "app_mention", user: "U1", text: "x", ts: "1.1", channel: "C1" });
  await sendSlackRequest({ url, secret: "s", request });
  await sendSlackRequest({ url, secret: "s", request, retry: 1 });
  await sendSlackRequest({ url, secret: "s", request: slackCommand({ text: "coder fix", response_url: `${slack.url}/commands/c1` }) });
  await app.stop(true);
  expect(received[1]?.body).toBe(received[0]?.body ?? "");
  expect(received[1]?.headers.get("x-slack-retry-num")).toBe("1");
  expect(new URLSearchParams(received[2]?.body).get("command")).toBe("/agent");
});
