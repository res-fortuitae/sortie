# Vercel Board

> The hosted setup now lives in [`apps/board`](../../apps/board/README.md), on OCI with the Postgres backend,
> a private Tailscale inspector and a Cloudflare Tunnel for signed machine requests. Its public app name is
> **Board**; Alex is the internal lead. The SQLite/Boat example below is retained as a standalone reference,
> not the deployment procedure for this installation. Never load `.env.prod` from an agent command.

Board is a separate component on its own always-on Boat VM, in its own repository. sortie has no Board
code and holds no Board credential. The listener is a client of [`/v1`](http-api.md).

```
you, Slack, GitHub, Linear ─▶ Board (local backend, SQLite)        sortie Worker
                                │ claim / renew / settle               ▲  │
                                └── listener ── signed /v1 ────────────┘  │ signed callbacks
              public :4200  /sortie ◀──────────────────────────────────────┤
                            /mcp    ◀── task bearer ── sortie /mcp proxy ◀──┘ ◀── session VM
              loopback :4100 /board (inspector, through Tailscale)
```

**Status.** Board is experimental (0.x, "behavior, APIs, and limits may change"); pin the version. `local()` is
documented for development, not production: keep off-box backups. `vb serve` is not used because it runs no sync and
only listens on loopback. The documented self-host alternative is `postgres()`, which needs a blob store; no
migration between the two is documented.

**Tested:** the code below typechecks against `@vercel/board` 0.57.1 and this repository. The listener and MCP handler ran against
a real in-memory Board with a stand-in for sortie (claim, start, block, follow-up, complete, cancel), and
`main.ts` served signed callbacks under Node 24. **Untested:** everything live, Boat's public port and its proxy,
Tailscale, restarts with a live lease, `local()` under load, backups, and every sync adapter.

## Set up

1. VM (a small one is about $13 a month):

   ```sh
   boat new --type small --no-auto-stop --no-env     # prints the id
   boat host <id> 4200 --public                      # https://<subdomain>-4200.on.boat.dev
   boat ssh <id>
   ```

   Only 4200 is public; each route there authenticates itself. Publish 4100 to your tailnet only
   (`tailscale serve --bg 4100`): the inspector acts as the app for whoever reaches it.
2. sortie: the shipped agents list `mcp: { board: {} }`; give it to your own agents too, since a create that brings a `board` credential for an
   agent without it is refused. Deploy with

   ```sh
   HTTP_API_KEYS=[{"id":"board","secret":"<openssl rand -hex 32>"}]
   HTTP_CALLBACK_HOSTS=<subdomain>-4200.on.boat.dev
   ```

   The callback is signed with the **first** key, so keep `board` first, or give the receiver every key.
3. Repository: sortie as a submodule, since `@sortie/client` is not published.

   ```json
   {
     "name": "board-vm", "private": true, "type": "module",
     "workspaces": ["vendor/sortie/packages/client", "vendor/sortie/packages/core"],
     "dependencies": {
       "@sortie/client": "workspace:*", "@sortie/core": "workspace:*",
       "@vercel/board": "0.57.1", "@effect/platform-node": "4.1.4", "effect": "4.1.4"
     }
   }
   ```

   Match sortie's own `effect` version. `bun install`, then `node src/main.ts` (Node ≥ 22.18; use 24).
4. Environment, in a file with mode 600:

   ```sh
   BOARD_DIR=/home/user/board-data
   PUBLIC_URL=https://<subdomain>-4200.on.boat.dev
   LISTENER_SECRET=<openssl rand -hex 32>            # claim tokens and MCP bearers, not the signing key
   SORTIE_URL=https://<worker>
   SORTIE_KEY_ID=board
   SORTIE_KEY_SECRET=<the key above>
   OWNER_ACTORS=board:client:me                      # the profile you pick in the inspector
   ```

5. Service, so it returns after a resume:

   ```ini
   # /etc/systemd/system/board.service
   [Unit]
   After=network-online.target
   Wants=network-online.target
   [Service]
   User=user
   WorkingDirectory=/home/user/board-vm
   EnvironmentFile=/home/user/board.env
   ExecStart=/usr/bin/env node src/main.ts
   Restart=always
   [Install]
   WantedBy=multi-user.target
   ```

6. Nightly, off the box: `sqlite3 local.db ".backup …"` of `BOARD_DIR`, plus the attachments folder. Boat's own snapshots are
   file-level copies of a running disk; do not rely on them for SQLite.
7. Open the inspector, pick the profile `me`, and create a task in `work/…` with the label `agent=coder`. `blocked` means a person is needed: reply in the thread, then unblock.

## The listener

Level-triggered: it reads Board's tasks and sortie's session state on every wake and every 30 seconds, so a lost
callback or a restart costs time, not work. Claim tokens are derived, so a restarted listener keeps its claims.
It acts only on tasks made by `OWNER_ACTORS`, because a task's text is instructions.

`src/listener.ts`

```ts
import {
  CallbackReceiver, type CreateSession, isTerminalStatus, SessionId, type SessionView, Signature, SortieClient,
} from "@sortie/client";
import { McpServerName } from "@sortie/core";
import { type Board, BoardError, type MessageView } from "@vercel/board";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { createHmac, timingSafeEqual } from "node:crypto";

export interface ListenerOptions {
  readonly team: Board;
  /** A subtree, with its slash: `work/`. */
  readonly channel: string;
  /** Actors (`task.by`, `message.by.actor`) whose words are instructions. */
  readonly owners: ReadonlySet<string>;
  /** Public origin of the callback and MCP routes; its host is in HTTP_CALLBACK_HOSTS. */
  readonly publicUrl: string;
  /** Derives claim tokens and MCP bearers; not a sortie signing key. */
  readonly secret: Redacted.Redacted<string>;
}
export class Listener extends Context.Service<Listener, ListenerOptions>()("board-vm/Listener") {}

export class BoardCallFailed extends Schema.TaggedError<BoardCallFailed>()("BoardCallFailed", { code: Schema.String }) {}
const call = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => new BoardCallFailed({ code: error instanceof BoardError ? error.code : "unexpected" }),
  });

const LEASE_SECONDS = 300;
const MCP_TTL_MS = 4 * 60 * 60_000;
const BOARD = McpServerName.make("board");
const mac = (secret: Redacted.Redacted<string>, text: string) =>
  createHmac("sha256", Redacted.value(secret)).update(text).digest("base64url");

/** 32 bytes in base64url, as Board asks, and the same after a restart. */
const claimToken = (options: ListenerOptions, taskId: string) => mac(options.secret, `claim:${taskId}`);

const mintBearer = (options: ListenerOptions, taskId: string) =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const claims = `${taskId}.${now + MCP_TTL_MS}`;
    return Redacted.make(`${claims}.${mac(options.secret, `mcp:${claims}`)}`);
  });

/** The task a bearer is for. */
export const verifyBearer = (options: ListenerOptions, header: string | null) =>
  Effect.map(Clock.currentTimeMillis, (now): Option.Option<string> => {
    const [, taskId = "", expires = "", given = ""] = /^Bearer ([\w-]+)\.(\d+)\.([\w-]{43})$/.exec(header ?? "") ?? [];
    const expected = mac(options.secret, `mcp:${taskId}.${expires}`);
    const valid = given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    return valid && Number(expires) > now ? Option.some(taskId) : Option.none();
  });

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Start the task's session, or go on with the one it had. */
const dispatch = (task: MessageView, epoch: number, known: SessionView | undefined) =>
  Effect.gen(function* () {
    const options = yield* Listener;
    const sortie = yield* SortieClient;
    const mcp = { [BOARD]: { bearer: yield* mintBearer(options, task.id), url: `${options.publicUrl}/mcp` } };
    if (known !== undefined) {
      const { replies } = yield* call(() => options.team.thread(task.id, { limit: 100 }));
      const asked = replies.findLast(({ by }) => options.owners.has(by.actor));
      const text = asked?.text ?? "Continue the task.";
      yield* sortie.message(known.sessionId, { text, messageId: `${task.id}:${epoch}`, mcp });
      return known.sessionId;
    }
    const payload: CreateSession = {
      agent: task.labels["agent"] ?? "coder",
      prompt: task.text,
      metadata: { task: task.id },
      callback: { url: `${options.publicUrl}/sortie`, events: ["*"] },
      mcp,
    };
    return (yield* sortie.create(`${task.id}:${epoch}`, payload)).sessionId;
  });

const settle = (taskId: string, epoch: number, view: SessionView) =>
  Effect.gen(function* () {
    const options = yield* Listener;
    const team = options.team.as("listener");
    const held = team.tasks.held(taskId, { epoch, token: claimToken(options, taskId) });
    const { handoff, error } = view;
    const summary = [handoff?.summary ?? error?.message ?? view.status, handoff?.pullRequest?.url ?? ""].join("\n").trim();
    // The same id posts once, so a repeat after a crash is harmless.
    yield* call(() => team.reply(taskId, { text: clip(summary, 9000), id: `${view.sessionId}:${view.lastEventSeq}` }));
    yield* call(() =>
      view.status === "completed"
        ? held.complete(clip(summary, 900))
        : held.block(clip(error?.message ?? `The session ${view.status}.`, 900), { kind: view.status }),
    );
    yield* call(() => team.label(taskId, { unset: ["sortie.running"] }));
  });

/** One look at one task: claim or keep it, then start, renew or settle. Safe to repeat at any point. */
const step = (listed: MessageView) =>
  Effect.gen(function* () {
    const options = yield* Listener;
    const sortie = yield* SortieClient;
    const team = options.team.as("listener");
    const claim = yield* call(() =>
      team.tasks.claim(listed.id, { token: claimToken(options, listed.id), lease: LEASE_SECONDS }),
    );
    yield* call(() => claim.renew(LEASE_SECONDS));
    const { task, epoch } = claim;
    const id = task.labels["sortie.session"];
    const known = id === undefined ? undefined : yield* sortie.get(SessionId.make(id));
    const ended = known !== undefined && isTerminalStatus(known.status);
    if (task.labels["sortie.epoch"] === String(epoch)) {
      return ended ? yield* settle(task.id, epoch, known) : undefined;
    }
    // A session that outlived the lease is kept.
    const sessionId = known !== undefined && !ended ? known.sessionId : yield* dispatch(task, epoch, known);
    const labels = { "sortie.session": sessionId, "sortie.epoch": String(epoch), "sortie.running": "yes" };
    yield* call(() => team.label(task.id, { set: labels }));
  });

const tasksIn = (state: "ready" | "claimed" | "blocked" | "canceled", label: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const { team, channel } = yield* Listener;
    const page = yield* call(() => team.tasks.list({ channel, state, label, limit: 50 }));
    return page.tasks.map(({ message }) => message);
  });

const quietly = <E, R>(what: string, effect: Effect.Effect<unknown, E, R>) =>
  effect.pipe(Effect.catchCause((cause) => Effect.logWarning(what, cause)), Effect.asVoid);

/** Level-triggered: the truth is Board's task list and sortie's session state. */
export const tick = Effect.gen(function* () {
  const { owners, team } = yield* Listener;
  const sortie = yield* SortieClient;
  const open = [...(yield* tasksIn("claimed")), ...(yield* tasksIn("ready"))];
  const ours = open.filter(({ task }) => task !== undefined && owners.has(task.by));
  yield* Effect.forEach(ours, (task) => quietly(`task ${task.id}`, step(task)), { concurrency: 3, discard: true });
  // Called off or held by a person: stop the run.
  const off = [...(yield* tasksIn("canceled", { "sortie.running": "yes" })), ...(yield* tasksIn("blocked", { "sortie.running": "yes" }))];
  yield* Effect.forEach(off, ({ id, labels }) =>
    quietly(
      `stop ${id}`,
      sortie.stop(SessionId.make(labels["sortie.session"] ?? "")).pipe(
        Effect.andThen(call(() => team.as("listener").label(id, { unset: ["sortie.running"] }))),
      ),
    ),
  { discard: true });
});

/** The callback route. The event only wakes the loop, which reads the session itself. */
export const callback = (request: Request, wake: Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    const receiver = yield* CallbackReceiver;
    const target = Signature.targetOf(new URL(request.url));
    const body = yield* Effect.promise(() => request.text());
    yield* receiver.receive({ method: request.method, target, headers: request.headers, body }, () => wake);
    return new Response(null, { status: 204 });
  }).pipe(Effect.catchTag("InvalidCallback", ({ status, reason }) => Effect.succeed(new Response(reason, { status }))));
```

`src/mcp.ts`: the per-task MCP server. Its bearer names one task for 4 hours and stops working when the task is no longer claimed.

```ts
import { Effect, Option, Schema } from "effect";
import { Listener, verifyBearer } from "./listener.ts";

const Rpc = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
});
const decodeRpc = Schema.decodeUnknownOption(Schema.fromJsonString(Rpc));
const decodeInit = Schema.decodeUnknownOption(Schema.Struct({ protocolVersion: Schema.String }));
const decodeCall = Schema.decodeUnknownOption(
  Schema.Struct({ name: Schema.String, arguments: Schema.optionalKey(Schema.Struct({ text: Schema.optionalKey(Schema.String) })) }),
);

/** No tool takes a task: the bearer says which. */
const tools = [
  { name: "task_get", description: "The task and its thread.", inputSchema: { type: "object", properties: {} } },
  {
    name: "task_note",
    description: "Reply in the task's thread.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
];

/** Stateless streamable HTTP: one JSON-RPC message per POST, plain JSON answers. */
export const mcp = (request: Request) =>
  Effect.gen(function* () {
    const options = yield* Listener;
    const taskId = yield* verifyBearer(options, request.headers.get("authorization"));
    if (Option.isNone(taskId)) return new Response(null, { status: 401 });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const rpc = decodeRpc(yield* Effect.promise(() => request.text()));
    if (Option.isNone(rpc)) return new Response(null, { status: 400 });
    const { id, method, params } = rpc.value;
    if (id === undefined) return new Response(null, { status: 202 });
    const answer = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const text = (value: string, isError = false) => answer({ content: [{ type: "text", text: value }], isError });
    const agent = options.team.as("agent", { can: { [options.channel]: ["read", "post"] } });

    if (method === "initialize") {
      const protocolVersion = Option.match(decodeInit(params), { onNone: () => "2025-06-18", onSome: (init) => init.protocolVersion });
      return answer({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "board", version: "1" } });
    }
    if (method === "ping") return answer({});
    if (method === "tools/list") return answer({ tools });
    const tool = method === "tools/call" ? decodeCall(params) : Option.none();
    if (Option.isNone(tool)) return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method" } });

    const thread = yield* Effect.promise(() => agent.thread(taskId.value, { limit: 50 }));
    if (thread.message.task?.state !== "claimed") return text("This task is no longer yours. Stop.", true);
    switch (tool.value.name) {
      case "task_get":
        return text(JSON.stringify([thread.message, ...thread.replies].map(({ by, text }) => ({ by: by.actor, text }))));
      case "task_note": {
        const note = tool.value.arguments?.text ?? "";
        if (note === "") return text("text is required", true);
        yield* Effect.promise(() => agent.reply(taskId.value, { text: note.slice(0, 4000) }));
        return text("noted");
      }
      default:
        return text("unknown tool", true);
    }
  });
```

`src/main.ts`

```ts
import { layerCallbackLogMemory, layerCallbackReceiver, layerSortieClient } from "@sortie/client";
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node";
import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { inspector } from "@vercel/board/inspect";
import { Config, Duration, Effect, Layer, Queue } from "effect";
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { createServer } from "node:http";
import { callback, Listener, tick } from "./listener.ts";
import { mcp } from "./mcp.ts";

const serve = <E, R>(port: number, host: string, handle: (request: Request) => Effect.Effect<Response, E, R>) =>
  HttpServer.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const web = yield* HttpServerRequest.toWeb(request);
      return HttpServerResponse.fromWeb(yield* handle(web));
    }).pipe(Effect.catchCause((cause) => Effect.as(Effect.logError("request failed", cause), HttpServerResponse.empty({ status: 500 })))),
  ).pipe(Layer.provide(NodeHttpServer.layer(createServer, { port, host })));

const main = Layer.unwrap(
  Effect.gen(function* () {
    const publicUrl = yield* Config.String("PUBLIC_URL");
    const secret = yield* Config.Redacted("LISTENER_SECRET");
    const key = { id: yield* Config.String("SORTIE_KEY_ID"), secret: yield* Config.Redacted("SORTIE_KEY_SECRET") };
    const owners = new Set((yield* Config.String("OWNER_ACTORS")).split(","));
    const baseUrl = yield* Config.String("SORTIE_URL");

    const team = board({ backend: local({ dir: yield* Config.String("BOARD_DIR") }), url: publicUrl, basePath: "/api/board" });
    const page = inspector({ board: team, basePath: "/board" });
    const wakes = yield* Queue.sliding<void>(1);
    const wake = Queue.offer(wakes, undefined);

    const loop = tick.pipe(
      Effect.catchCause((cause) => Effect.logError("tick failed", cause)),
      Effect.andThen(Queue.take(wakes).pipe(Effect.timeoutOption(Duration.seconds(30)))),
      Effect.forever,
    );
    return Layer.mergeAll(
      Layer.effectDiscard(Effect.forkScoped(loop)),
      serve(4100, "127.0.0.1", (request) => Effect.promise(() => page(request))),
      serve(4200, "0.0.0.0", (request) =>
        Effect.gen(function* () {
          const { pathname } = new URL(request.url);
          if (pathname === "/sortie") return yield* callback(request, wake);
          if (pathname === "/mcp") return yield* mcp(request);
          if (pathname.startsWith("/api/board/webhooks/")) return yield* Effect.promise(() => team.fetch(request));
          return new Response("not found", { status: 404 });
        }),
      ),
    ).pipe(
      Layer.provide(Layer.succeed(Listener, { team, channel: "work/", owners, publicUrl, secret })),
      Layer.provide(layerSortieClient({ baseUrl, key }).pipe(Layer.provide(FetchHttpClient.layer))),
      Layer.provide(layerCallbackReceiver([key]).pipe(Layer.provide(layerCallbackLogMemory))),
    );
  }),
);

NodeRuntime.runMain(Layer.launch(main));
```

Left out on purpose: a daily budget, an attempt limit, handoff and subtask tools (pass `x-sortie-depth` on as `depth`), a durable `CallbackLog` (a
repeat only wakes the loop), more than 50 open tasks, push notifications, and an access policy for `vb` from your laptop (`authenticate` in `board()`).

## Slack, GitHub and Linear through Board

Use a **second app per platform**. One app has one webhook URL, so sortie's cannot be shared. The grammars do not
overlap: sortie ignores `!board`. Give each channel, repository or team to one path. The public port forwards only `/api/board/webhooks/*` to
Board.

| | Webhook | Permissions and events (Board's docs) |
|---|---|---|
| Slack | `…/api/board/webhooks/slack` | scopes `channels:history` `groups:history` `channels:read` `groups:read` `chat:write` `chat:write.customize` `reactions:read` `reactions:write` `users:read` `users:read.email` `files:read` `files:write`; events `message.channels` `message.groups` `reaction_added` `reaction_removed` |
| GitHub | `…/api/board/webhooks/github` | Issues and Pull requests read and write, Actions read; events pull requests, reviews, review comments, issues, issue comments, workflow runs |
| Linear | `…/api/board/webhooks/linear` | `actor=app`, scopes `read,write,comments:create,issues:create`; Issues and Comments. Not Agent session events |

Adapters without Vercel Connect: `npm i chat @chat-adapter/slack` (or `github`, `linear`). Slack, typechecked only:

```ts
import { createSlackAdapter } from "@chat-adapter/slack";
import { slack } from "@vercel/board/sync-slack";

export interface SlackOptions {
  readonly botToken: string;
  readonly signingSecret: string;
  /** `U…`: only this person's `!board <agent> …` becomes a task. */
  readonly ownerId: string;
  /** The Slack channel Board owns, and the board channel it mirrors to. */
  readonly from: string;
  readonly to: string;
}

export const slackSync = ({ botToken, signingSecret, ownerId, from, to }: SlackOptions) =>
  slack({ adapter: createSlackAdapter({ botToken, signingSecret }) }, async (sync) => {
    if (sync.direction === "out") return void (await sync.deliver());
    if (sync.channel !== from) return;
    const { root } = await sync.import(to);
    const { event } = sync;
    if (root === null || event.kind !== "message" || !event.isRoot || event.author.id !== ownerId) return;
    const agent = /^!board\s+([a-z][a-z0-9-]{1,31})\s/.exec(event.text)?.[1];
    if (agent === undefined) return;
    await sync.board.label(root, { set: { agent } });
    await sync.board.tasks.create({ re: root });
  });
```

Pass it as `sync: { slack: slackSync({…}) }` to `board()`, and add the task's actor (the last part is the Slack user id; read it from the first
imported task, the exact form on a self-hosted board is unverified) to `OWNER_ACTORS`. GitHub and Linear work the same way with
`github(…)` and `linear(…)`; GitHub is inbound only unless the function delivers. Board's Linear sync carries comments, not agent sessions.
