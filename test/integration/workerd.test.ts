/**
 * The Worker and its Durable Objects in workerd, through Alchemy's own bundler
 * and local runtime. No account and no login: every binding is local, and Boat
 * is an address nobody answers on.
 */
import { WorkerBundle } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown";
import { type Module, Runtime } from "@alchemy.run/cloudflare-runtime/core";
import * as Bindings from "@alchemy.run/cloudflare-runtime/core/bindings";
import { layerRuntime } from "@alchemy.run/cloudflare-runtime/core/RuntimeServices";
import { Credentials } from "@distilled.cloud/cloudflare/Credentials";
import { agents } from "@sortie/agents";
import { layerSortieClient, SortieClient } from "@sortie/client";
import { NodeServices } from "@effect/platform-node";
import { beforeAll, afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crypto, RescueRef, type StartRequest, StartRequestJson } from "@sortie/core";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { Timing } from "@sortie/session/Limits";
import { KEY, SECRETS, throwawayKey } from "./world.ts";

setDefaultTimeout(60_000);

const COMPATIBILITY = { date: "2026-11-01", flags: ["nodejs_compat"] };
const DAY = 86_400_000;
const QUEUE = "session-events";
const DEAD = "dead-events";
const STACK = { name: "Sortie", stage: "smoke" };
const storage = mkdtempSync(join(tmpdir(), "sortie-workerd-"));
const scope = Scope.makeUnsafe();
const output: Array<string> = [];
let origin = "";

/** Boat, as far as one VM needs it; the VM's runner only takes its start request. */
const boat: { deleted: boolean; request: StartRequest | undefined; readonly calls: Array<string>; readonly created: Array<string> } = {
  deleted: false,
  request: undefined,
  calls: [],
  created: [],
};
/** GitHub: where the App is installed, once a test says so. */
const github: { installed: boolean; mints: number; asked: number; refused: number; gate: Promise<void> } = {
  installed: false,
  mints: 0,
  asked: 0,
  refused: 0,
  gate: Promise.resolve(),
};
const githubAnswer = async (request: Request, pathname: string): Promise<Response | undefined> => {
  if (!github.installed) return undefined;
  switch (`${request.method} ${pathname}`) {
    case "GET /repos/res-fortuitae/sortie/installation":
      github.asked += 1;
      await github.gate;
      return Response.json({ id: 7 });
    case "POST /app/installations/7/access_tokens":
      github.mints += 1;
      return Response.json({ token: `ghs_${github.mints}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    case "GET /res-fortuitae/sortie.git/info/refs":
      return github.refused-- > 0 ? new Response("no", { status: 401 }) : new Response("refs");
    default:
      return undefined;
  }
};
const decodeStart = Schema.decodeSync(StartRequestJson);
const boatServer: Bun.Server<undefined> = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request): Promise<Response> => {
    const { pathname, origin: self } = new URL(request.url);
    boat.calls.push(`${request.method} ${pathname}`);
    const answer = await githubAnswer(request, pathname);
    if (answer !== undefined) return answer;
    if (pathname === "/sandboxes" && request.method === "POST") boat.created.push(await request.clone().text());
    const sandbox = { id: "sbx_1", name: "sbx", state: "ready", desktopAvailable: false, labels: {} };
    switch (`${request.method} ${pathname}`) {
      case "POST /sandboxes":
        return Response.json({ sandbox }, { status: 201 });
      case "GET /sandboxes/sbx_1":
        return boat.deleted ? Response.json({ error: "not_found", message: "gone" }, { status: 404 }) : Response.json({ sandbox });
      case "POST /sandboxes/sbx_1/host":
        // Not yet: only the session's alarm asks again.
        return boat.calls.filter((call) => call.endsWith("/host")).length === 1
          ? Response.json({ error: "sandbox_starting", message: "starting" }, { status: 409 })
          : Response.json({ ok: true, type: "port.hosted", url: `${self}/?_token=t` });
      case "DELETE /sandboxes/sbx_1":
        boat.deleted = true;
        return Response.json({ ok: true, type: "deletion", operation: { id: "bdop_1", status: "pending" } }, { status: 202 });
      case "GET /deletion-operations/bdop_1":
        return Response.json({ ok: true, type: "deletion", operation: { id: "bdop_1", status: "completed" } });
      case "POST /api/chat.postMessage":
      case "POST /api/agents.sessions.setStatus":
        return Response.json({ ok: true, ts: "1700000000.000200" });
      case "GET /health":
        return new Response("ok");
      case "POST /start":
        boat.request = decodeStart(await request.text());
        return Response.json({ accepted: true }, { status: 202 });
      default:
        // GitHub, too: the App is installed nowhere.
        return Response.json({ message: "Not Found", error: "not_found" }, { status: 404 });
    }
  },
});

/** The class is only named here; its constructor is in the bundle. */
const exported = { kind: "durableObject", constructor: Effect.void, services: undefined } as never;

const build = Effect.gen(function* () {
  const bundler = yield* WorkerBundle;
  const bundle = yield* bundler.build({
    id: "ControlPlane",
    main: join(import.meta.dir, "../../apps/control-plane/src/Worker.ts"),
    compatibility: COMPATIBILITY,
    entry: { kind: "effect", exports: { SessionDO: exported, TenantDO: exported } },
    stack: STACK,
    extraOptions: undefined,
  });
  const modules = bundle.files.map(
    ({ path, content }): Module => ({
      name: path,
      type: "ESModule",
      content: typeof content === "string" ? content : new TextDecoder().decode(content),
    }),
  );
  return [{ name: "entry.js", type: "ESModule" as const, content: skewable(modules[0]?.name ?? "") }, ...modules];
});

/**
 * The Worker, whose clock the test may set forward: nothing waits 30 days. Its
 * signatures take a while, so requests that arrive together overlap.
 */
const skewable = (main: string) => `
import Main from "./${main}";
export * from "./${main}";
const now = Date.now.bind(Date);
let skew = 0;
Date.now = () => now() + skew;
const sign = SubtleCrypto.prototype.sign;
SubtleCrypto.prototype.sign = async function (...args) {
  await new Promise((resolve) => setTimeout(resolve, 20));
  return sign.apply(this, args);
};
export default class extends Main {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/skew") return super.fetch(request);
    skew = Number(url.searchParams.get("ms"));
    return new Response(null, { status: 204 });
  }
}
`;

const start = Effect.gen(function* () {
  const modules = yield* build;
  const runtime = yield* Runtime;
  const env: Readonly<Record<string, string>> = {
    ENCRYPTION_KEY: SECRETS.encryptionKey,
    GITHUB_APP_ID: "1",
    GITHUB_APP_SLUG: "sortie",
    GITHUB_APP_PRIVATE_KEY: yield* throwawayKey,
    GITHUB_CLIENT_ID: "c",
    GITHUB_API_URL: boatServer.url.origin,
    GITHUB_WEB_URL: boatServer.url.origin,
    GITHUB_GIT_URL: boatServer.url.origin,
    GITHUB_CLIENT_SECRET: SECRETS.githubClient,
    HTTP_INTEGRATION_SECRET: SECRETS.http,
    CLAUDE_CODE_OAUTH_TOKEN: SECRETS.claude,
    SLACK_BOT_TOKEN: SECRETS.slackBot,
    SLACK_SIGNING_SECRET: SECRETS.slackSigning,
    SLACK_API_URL: `${boatServer.url.origin}/api`,
    OWNER_SLACK_TEAM_IDS: "T1",
    OWNER_SLACK_USER_IDS: "UOWNER",
    BOAT_SANDBOXES_KEY: JSON.stringify({ _tag: "Redacted", value: "boat-key" }),
    BOAT_API_BASE_URL: boatServer.url.origin,
    BOAT_ORG: "",
    BOAT_ENVIRONMENT: "sortie",
    // As Alchemy binds the attributes of resources.
    SessionEvents_queueName: QUEUE,
    DeadEvents_queueName: DEAD,
    SampleRunner_name: "sample-runner",
    BOAT_OWNER_LABELS: "{}",
  };
  return yield* runtime.start({
    name: "control-plane",
    compatibilityDate: COMPATIBILITY.date,
    compatibilityFlags: COMPATIBILITY.flags,
    modules,
    bindings: [
      ...Object.entries(env).map(([name, value]) => Bindings.Text.local(name, value)),
      Bindings.Queue.local({ binding: "SessionEvents", queueName: QUEUE }),
      Bindings.R2Bucket.local({ binding: "RescueBucket" }),
      Bindings.DurableObjectNamespace.local({ binding: "SessionDO", className: "SessionDO" }),
      Bindings.DurableObjectNamespace.local({ binding: "TenantDO", className: "TenantDO" }),
    ],
    durableObjectNamespaces: [
      { className: "SessionDO", sql: true },
      { className: "TenantDO", sql: true },
    ],
    queueConsumers: [
      { queueName: QUEUE, maxBatchSize: 1 },
      { queueName: DEAD, maxBatchSize: 1 },
    ],
    logging: { verbose: true, onOutput: (chunk) => void output.push(String(chunk)) },
  });
});

beforeAll(async () => {
  const url = await Effect.runPromise(
    start.pipe(
      Effect.provide(
        layerRuntime({ api: { accountId: "local" }, storage: { directory: storage } }).pipe(
          // Only a remote binding would ask for them.
          Layer.provide(Layer.succeed(Credentials, Effect.die(new Error("no account")))),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
        ),
      ),
      Scope.provide(scope),
    ),
  );
  origin = url.origin;
});
afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  await boatServer.stop(true);
  rmSync(storage, { recursive: true, force: true });
});

const eventually = async <A>(what: string, look: () => A | false | Promise<A | false>): Promise<A> => {
  for (let i = 0; i < 400; i++) {
    const found = await look();
    if (found !== false) return found;
    await Bun.sleep(50);
  }
  throw new Error(`${what} did not happen\n${boat.calls.join("\n")}\n${output.join("").slice(-4000)}`);
};

const asked = <A, E>(use: (client: SortieClient["Service"]) => Effect.Effect<A, E>) =>
  SortieClient.pipe(
    Effect.flatMap(use),
    Effect.provide(layerSortieClient({ baseUrl: origin, key: KEY }).pipe(Layer.provide(FetchHttpClient.layer))),
  );
const client = <A, E>(use: (client: SortieClient["Service"]) => Effect.Effect<A, E>) => Effect.runPromise(asked(use));

/** The same, as of `skew` ms from now. */
const later = <A, E>(skew: number, use: (client: SortieClient["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    TestClock.setTime(Date.now() + skew).pipe(Effect.andThen(asked(use)), Effect.result, Effect.provide(TestClock.layer())),
  );
const skewed = async (ms: number) => expect((await fetch(`${origin}/skew?ms=${ms}`)).status).toBe(204);

/** Dials as the runner does; `opened` once it is known. */
const connect = async (url: string, token: string) => {
  // Bun's WebSocket takes headers; the DOM types do not know.
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as never);
  const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve));
  const opened = await new Promise<boolean>((resolve) => {
    socket.addEventListener("open", () => resolve(true));
    socket.addEventListener("error", () => resolve(false));
    void closed.then(() => resolve(false));
  });
  return { socket, opened, closed };
};

describe("in workerd", () => {
  test("requests that arrive together at a cold isolate are all answered", async () => {
    const abandoned = new AbortController();
    const lost = fetch(`${origin}/health`, { signal: abandoned.signal }).then(
      ({ status }) => status,
      () => 0,
    );
    const answers = Array.from({ length: 12 }, async () => {
      const response = await fetch(`${origin}/v1/agents`, { signal: AbortSignal.timeout(20_000) });
      await response.text();
      return response.status;
    });
    await Bun.sleep(15);
    abandoned.abort();
    expect(await Promise.all(answers)).toEqual(answers.map(() => 401));
    await lost;
  });

  test("it constructs and answers", async () => {
    const health = await fetch(`${origin}/health`);
    if (health.status !== 200) throw new Error(`${health.status} ${await health.text()}\n${output.join("").slice(-5000)}`);
    expect(await health.text()).toBe("ok");
    expect((await fetch(`${origin}/v1/agents`)).status).toBe(401);
  });

  test("the HTTP API, with the deployed agents", async () => {
    expect((await client((sortie) => sortie.agents)).map(({ name }) => String(name))).toEqual(agents.map(({ input }) => input.name));
  });

  test("Durable Object storage and alarms, the runner's socket, R2", async () => {
    const { sessionId } = await client((sortie) => sortie.create("k1", { agent: "coder", prompt: "Say hello." }));
    const { request } = await eventually("the start request", () => boat.request !== undefined && boat);
    const token = Redacted.value(request!.sessionToken);
    expect(request!.sessionKey).toContain(sessionId.replace("_", "_5f"));

    expect(JSON.parse(boat.created[0] ?? "")).toMatchObject({ from: "sample-runner", noEnv: false, snapshots: false, monitoring: false });
    expect(boat.created.join()).not.toContain(SECRETS.claude);

    // The runner's control channel, over the Durable Object's hibernatable socket.
    const url = `${origin.replace("http", "ws")}/vm/${request!.sessionKey}/ws`;
    const refused = await fetch(url.replace("ws", "http"), { headers: { authorization: `Bearer ${token}` } });
    expect(refused.status).toBe(426);
    expect((await connect(url, "wrong")).opened).toBe(false);
    const acks: Array<number> = [];
    const commands: Array<string> = [];
    const hear = ({ data }: MessageEvent) => {
      const frame: { _tag: string; ack?: number } = JSON.parse(String(data));
      if (frame._tag === "Ack") acks.push(frame.ack ?? 0);
      else commands.push(frame._tag);
    };
    // A runner that dials again replaces the connection it lost.
    const first = await connect(url, token);
    expect(first.opened).toBe(true);
    const { socket } = await connect(url, token);
    expect((await first.closed).code).toBe(4000);
    socket.addEventListener("message", hear);
    socket.send(JSON.stringify({ _tag: "Hello", runnerVersion: "smoke", seq: 1 }));
    socket.send(JSON.stringify({ _tag: "Thought", text: "hello from a VM", ephemeral: false, seq: 2 }));
    await eventually("the acknowledgement", () => acks.includes(2));
    expect((await client((sortie) => sortie.get(sessionId))).status).toBe("running");

    // Long enough for garbage to be collected: nothing of it may reset the object.
    for (let i = 0; i < 100; i++) await client((sortie) => sortie.get(sessionId));
    expect(socket.readyState).toBe(WebSocket.OPEN);

    // R2, through the rescue route.
    const rescue = `${origin}/rescue/${request!.sessionKey}?kind=patch&headSha=${"a".repeat(40)}`;
    const upload = (bearer: string) =>
      fetch(rescue, {
        method: "PUT",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/octet-stream" },
        body: "diff --git",
      });
    expect((await upload("wrong")).status).toBe(401);
    const stored = await upload(token);
    expect(stored.status).toBe(201);
    const ref = Schema.decodeUnknownSync(RescueRef)(await stored.json());
    socket.send(JSON.stringify({ _tag: "RescueUploaded", kind: "patch", key: ref.key, bytes: ref.bytes, headSha: ref.headSha, seq: 3 }));

    // Nobody grants this agent an MCP server.
    const mcp = await fetch(`${origin}/mcp/${request!.sessionKey}/linear`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(502); // Linear is granted, but this fixture has no installed OAuth credential.

    await client((sortie) => sortie.stop(sessionId));
    await eventually("the stop command", () => commands.includes("Stop"));
    socket.send(JSON.stringify({ _tag: "TurnCompleted", text: "Stopped.", isError: false, costUsd: 0, numTurns: 1, seq: 4 }));
    const view = await eventually("the end", async () => {
      const now = await client((sortie) => sortie.get(sessionId));
      return now.status === "stopped" && now;
    });
    expect(view.handoff).toMatchObject({ outcome: "stopped", pushed: false, rescue: { key: ref.key } });
    await eventually("the deletion's confirmation", () => boat.calls.includes("GET /deletion-operations/bdop_1"));
    const link = new URL(view.handoff?.rescue?.url ?? "");
    const fetched = await fetch(`${origin}${link.pathname}${link.search}`);
    expect(await fetched.text()).toBe("diff --git");
    expect((await upload(token)).status).toBe(401);

    const { events } = await client((sortie) => sortie.events(sessionId));
    expect(events.map(({ type }) => type)).toEqual(["thought", "session.stopped"]);

    // Its retention: forgotten after it, and not before. What an event leaves due is done at once.
    const at = async (skew: number) => {
      await skewed(skew);
      await later(skew, (sortie) => sortie.stop(sessionId));
      await Bun.sleep(300);
      return (await later(skew, (sortie) => sortie.get(sessionId)))._tag;
    };
    try {
      expect(await at(Timing.retentionMs - DAY)).toBe("Success");
      await eventually("the wipe", async () => (await at(Timing.retentionMs + DAY)) === "Failure");
    } finally {
      await skewed(0);
    }
    const missing = [
      await client((sortie) => Effect.flip(sortie.get(sessionId))),
      await client((sortie) => Effect.flip(sortie.events(sessionId))),
    ];
    expect(missing.map(({ _tag }) => _tag)).toEqual(["session_not_found", "session_not_found"]);

    expect(output.join("")).not.toContain(token);
    expect(output.join("")).not.toContain(SECRETS.claude);
  });

  test("a webhook goes through the queue; none exists for the HTTP integration", async () => {
    expect((await fetch(`${origin}/hooks/http`, { method: "POST", body: "{}" })).status).toBe(404);
    // Slack's signature over a body no one sent before.
    const send = async () => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const body = JSON.stringify({
        type: "event_callback",
        team_id: "T1",
        event_id: "Ev1",
        authorizations: [{ user_id: "UBOT", is_bot: true }],
        event: { type: "app_mention", user: "UOWNER", text: "<@UBOT> reviewer repo:acme/nope look", ts: "1700000000.000100", channel: "C1" },
      });
      const signature = await Effect.runPromise(Crypto.hmacSha256Hex(SECRETS.slackSigning, `v0:${timestamp}:${body}`));
      return fetch(`${origin}/hooks/slack`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": `v0=${signature}`,
        },
        body,
      });
    };
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    // Refused by the session, so the consumer ran and told the thread (the same stub).
    const posts = () => boat.calls.filter((call) => call === "POST /api/chat.postMessage").length;
    await eventually("the refusal", () => posts() >= 2);
    await Bun.sleep(500);
    expect(posts()).toBe(2);
  });

  describe("the git proxy, while a token is minted", () => {
    const refs = (signal: AbortSignal = AbortSignal.timeout(20_000)) =>
      fetch(`${origin}/git/${boat.request!.sessionKey}/res-fortuitae/sortie.git/info/refs?service=git-upload-pack`, {
        headers: { authorization: `Basic ${btoa(`x:${Redacted.value(boat.request!.sessionToken)}`)}` },
        signal,
      }).then(async (response) => `${response.status} ${await response.text()}`);
    /** Mints wait until it is called. */
    const hold = () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      github.gate = promise;
      github.asked = 0;
      return resolve;
    };
    let sessionId: Parameters<SortieClient["Service"]["stop"]>[0];

    beforeAll(async () => {
      Object.assign(boat, { deleted: false, request: undefined });
      const created = await client((sortie) => sortie.create("k-git", { agent: "coder", prompt: "Say hello." }));
      sessionId = created.sessionId;
      await eventually("the start request", () => boat.request !== undefined && true);
      github.installed = true;
    });
    afterAll(async () => {
      github.installed = false;
      await client((sortie) => sortie.stop(sessionId));
    });

    test("a client that breaks off leaves the next ones a token", async () => {
      const release = hold();
      const abandoned = new AbortController();
      const lost = refs(abandoned.signal).catch(() => "aborted");
      await eventually("the mint", () => github.asked > 0);
      abandoned.abort();
      expect(await lost).toBe("aborted");
      await Bun.sleep(200);
      const retries = [refs(), refs()];
      await Bun.sleep(200);
      release();
      expect(await Promise.all(retries)).toEqual(["200 refs", "200 refs"]);
    });

    test("requests that arrive together are all answered, and later ones reuse the token", async () => {
      // Refused, so the token of the test before is forgotten.
      github.refused = 1;
      expect(await refs()).toBe("401 no");
      const release = hold();
      const together = Array.from({ length: 8 }, () => refs());
      await eventually("the mint", () => github.asked > 0);
      await Bun.sleep(200);
      release();
      expect(await Promise.all(together)).toEqual(together.map(() => "200 refs"));
      const { mints } = github;
      expect(await refs()).toBe("200 refs");
      expect(github.mints).toBe(mints);
    });
  });
});
