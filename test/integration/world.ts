/**
 * The whole of sortie in one process: the Worker's routes, the queue, the
 * session engine, the integrations and the runner are the real ones. In
 * memory: Durable Objects, VMs, R2, Claude and Board. The fakes of Slack,
 * GitHub and Linear, and the Worker for the runner's `git`, listen on loopback.
 *
 * Time is a `TestClock`: it moves only when a test says so.
 */
import { handleRequest, layerEdge, type EdgeServices } from "@sortie/control-plane/routes/index";
import { BoatKey } from "@sortie/control-plane/BoatKey";
import { abandon, consume, MAX_RETRIES, retryDelaySeconds } from "@sortie/control-plane/Consumer";
import { QueuedEvent } from "@sortie/control-plane/EventSpool";
import * as Rpc from "@sortie/control-plane/Rpc";
import { type Settings, SettingsConfig } from "@sortie/control-plane/Settings";
import { layerControlPlane } from "@sortie/control-plane/Services";
import { layerSlackThreads } from "@sortie/control-plane/Threads";
import { outbound } from "@sortie/control-plane/Upstream";
import { QueueUnavailable, WebhookSink } from "@sortie/control-plane/Webhooks";
import { layerSortieClient, SortieClient } from "@sortie/client";
import { DEFAULT_HTTP_KEY_ID } from "@sortie/integration-http";
import {
  AgentName,
  layerMcpServers,
  McpServerName,
} from "@sortie/core";
import type { SessionEnvironment } from "@sortie/session";
import { layerAgentRegistryTest, layerRescueMemory, makeAgentBundle } from "@sortie/testing";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as ServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FakeGitHub,
  type FakeLinear,
  type FakeSlack,
  startFakeGitHub,
  startFakeLinear,
  startFakeSlack,
} from "../../apps/fakes/src/index.ts";
import { Board, BOARD_HOST, layerBoard } from "./board.ts";
import { Claude, layerClaude } from "./claude.ts";
import { layerSandboxReady, layerSessions, layerTenants, Sessions, Tenants } from "./sessions.ts";
import { layerVms, Vms } from "./vms.ts";
import { layerWorking, Working } from "./working.ts";

export const SECRETS = {
  encryptionKey: "enc-key-7f3a9c",
  claude: "sk-ant-oat01-claude-subscription-token",
  http: "http-signing-secret-51b2",
  slackBot: "xoxb-slack-bot-token-9a7d",
  slackSigning: "slack-signing-secret-3c44",
  githubWebhook: "github-webhook-secret-8e1f",
  githubClient: "github-client-secret-0d2a",
  linearWebhook: "linear-webhook-secret-6b0c",
  linearClient: "linear-client-secret-a9e3",
  linearToken: "lin_oauth_token_4f5e6d",
  linearMcp: "linear-mcp-bearer-77c1d0",
};
export const OWNER = { slack: "UOWNER", github: "1001", linear: "user_fake_1" };
export const TEAM = "TFAKE";
export const ORG = "org_fake";
export const PUBLIC_URL = "https://sortie.example";
export const KEY = { id: DEFAULT_HTTP_KEY_ID, secret: Redacted.make(SECRETS.http) };

const board = McpServerName.make("board");

export const agents = [
  makeAgentBundle({
    name: AgentName.make("coder"),
    description: "Writes code.",
    tools: { builtin: ["Read", "Edit", "Write"], allow: ["Read", "Edit", "Write"], deny: [] },
    mcp: { [board]: { allow: ["note"] } },
    handoffs: [AgentName.make("reviewer")],
  }),
  makeAgentBundle({
    name: AgentName.make("reviewer"),
    description: "Reads code.",
    git: { push: false, openPullRequest: false },
  }),
] as const;

const environments: ReadonlyArray<SessionEnvironment> = [
  {
    id: "sample",
    repo: { owner: "acme", name: "sample", baseBranch: "main" },
    workdir: "/home/user/workspace/sample",
    setupCommands: [],
    limits: {},
  },
];

export const throwawayKey = Effect.promise(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const text = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  return `-----BEGIN PRIVATE KEY-----\n${text.match(/.{1,64}/g)?.join("\n") ?? ""}\n-----END PRIVATE KEY-----`;
});

interface Servers {
  readonly slack: FakeSlack;
  readonly github: FakeGitHub;
  readonly linear: FakeLinear;
  readonly root: string;
  /** The Worker on loopback, for `git` and the rescue upload. */
  readonly vmOrigin: string;
  readonly serve: (handler: (request: Request) => Promise<Response>) => void;
  readonly privateKey: string;
}

const servers: Effect.Effect<Servers, never, Scope.Scope> = Effect.acquireRelease(
  Effect.gen(function* () {
    const root = mkdtempSync(join(tmpdir(), "sortie-integration-"));
    const slack = startFakeSlack({ port: 0, hostname: "127.0.0.1", botToken: SECRETS.slackBot });
    const linear = startFakeLinear({ port: 0, hostname: "127.0.0.1", organizationId: ORG });
    const github = startFakeGitHub({ port: 0, hostname: "127.0.0.1", dataDir: root });
    yield* Effect.promise(() => github.ready);
    // Installed on the one repository, under the ids its webhooks carry.
    github.state.installations.set("acme", 50001);
    github.state.repositoryIds.set("acme/sample", 100001);
    const handler = { current: (_request: Request): Promise<Response> => Promise.resolve(new Response(null, { status: 503 })) };
    const worker = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 255, fetch: (request) => handler.current(request) });
    return {
      slack,
      linear,
      github,
      root,
      vmOrigin: `http://127.0.0.1:${worker.port}`,
      serve: (next: (request: Request) => Promise<Response>) => {
        handler.current = next;
      },
      privateKey: yield* throwawayKey,
      stop: () => Promise.all([slack.stop(), linear.stop(), github.stop(), worker.stop(true)]),
    };
  }),
  ({ stop, root }) =>
    Effect.promise(stop).pipe(Effect.andThen(Effect.sync(() => rmSync(root, { recursive: true, force: true })))),
);

const settingsOf = (options: Servers, overrides: Readonly<Record<string, string>>): Effect.Effect<Settings> =>
  Effect.orDie(
    SettingsConfig.parse(
      ConfigProvider.fromUnknown({
        ENCRYPTION_KEY: SECRETS.encryptionKey,
        PUBLIC_URL,
        VM_PUBLIC_URL: options.vmOrigin,
        CLAUDE_CODE_OAUTH_TOKEN: SECRETS.claude,
        HTTP_INTEGRATION_SECRET: SECRETS.http,
        HTTP_CALLBACK_HOSTS: BOARD_HOST,
        HTTP_MAX_DEPTH: "2",
        MCP_SECRETS: JSON.stringify({ linear: SECRETS.linearMcp }),
        SLACK_BOT_TOKEN: SECRETS.slackBot,
        SLACK_SIGNING_SECRET: SECRETS.slackSigning,
        SLACK_API_URL: `${options.slack.url}/api`,
        GITHUB_WEBHOOK_SECRET: SECRETS.githubWebhook,
        LINEAR_CLIENT_ID: "linear-client",
        LINEAR_CLIENT_SECRET: SECRETS.linearClient,
        LINEAR_WEBHOOK_SECRET: SECRETS.linearWebhook,
        LINEAR_API_URL: options.linear.url,
        GITHUB_APP_ID: "12345",
        GITHUB_APP_SLUG: "sortie-agent",
        GITHUB_APP_PRIVATE_KEY: options.privateKey,
        GITHUB_CLIENT_ID: "github-client",
        GITHUB_CLIENT_SECRET: SECRETS.githubClient,
        GITHUB_API_URL: options.github.url,
        GITHUB_WEB_URL: options.github.url,
        GITHUB_GIT_URL: options.github.url,
        OWNER_SLACK_TEAM_IDS: TEAM,
        OWNER_SLACK_USER_IDS: OWNER.slack,
        OWNER_GITHUB_USER_IDS: OWNER.github,
        OWNER_LINEAR_ORGANIZATION_IDS: ORG,
        OWNER_LINEAR_USER_IDS: OWNER.linear,
        ...overrides,
      }),
    ),
  );

/** Requests to Board stay in the process; the rest goes to loopback. */
const layerHttp: Layer.Layer<HttpClient.HttpClient, never, Board | Working> = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const { handle } = yield* Board;
    const { during } = yield* Working;
    const real = yield* HttpClient.HttpClient;
    return outbound(
      HttpClient.make((request, url) =>
        url.hostname === BOARD_HOST
          ? HttpClientRequest.toWeb(request).pipe(
              Effect.orDie,
              Effect.flatMap(handle),
              Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
            )
          : url.hostname === "127.0.0.1" || url.hostname === "localhost"
            ? during(real.execute(request))
            : Effect.die(new Error(`unexpected request to ${url.hostname}`)),
      ),
    );
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

interface Queued {
  readonly body: string;
  readonly at: number;
  readonly attempt: number;
}

export class World extends Context.Service<
  World,
  {
    readonly slack: FakeSlack;
    readonly github: FakeGitHub;
    readonly linear: FakeLinear;
    readonly settings: Settings;
    readonly privateKey: string;
    /** The Worker's `fetch`. */
    readonly fetch: (path: string, init?: RequestInit) => Effect.Effect<Response>;
    /** Let everything that can happen now happen until `done`. */
    readonly until: (what: string, done: Effect.Effect<boolean>) => Effect.Effect<void>;
    /** Until nothing is left to do, and no process or request is in flight. */
    readonly settled: Effect.Effect<void>;
    /** Let time pass, firing every alarm on the way. */
    readonly pass: (duration: Duration.Input) => Effect.Effect<void>;
    /** Make the queue refuse the next `n` messages. */
    readonly failQueue: (n: number) => Effect.Effect<void>;
    readonly queued: Effect.Effect<number>;
    /** Everything stored, logged, answered and sent to an app. */
    readonly everything: Effect.Effect<string>;
  }
>()("test/World") {}

export type Services = World | Sessions | Tenants | Vms | Claude | Board | SortieClient;

/** Real time, for real sockets and processes. */
const breathe = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 2)));
const PATIENCE_MS = 8_000;

const make = (options: Servers, settings: Settings, logs: ReadonlyArray<string>) =>
  Layer.effect(
    World,
    Effect.gen(function* () {
      const sessions = yield* Sessions;
      const tenants = yield* Tenants;
      const boardListener = yield* Board;
      const context = yield* Effect.context<EdgeServices>();
      const queue = yield* Queueing;
      const working = yield* Working;
      const answers = yield* Ref.make<ReadonlyArray<string>>([]);

      const edge = (request: Request) =>
        handleRequest.pipe(
          Effect.provideService(HttpServerRequest, ServerRequest.fromWeb(request)),
          Effect.map((response) => HttpServerResponse.toWeb(response, { context })),
          Effect.provide(context),
          working.during,
        );
      const run = Effect.runPromiseWith(context);
      options.serve((request) => run(edge(request)));

      const handle = ({ body, attempt }: Queued) =>
        Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(body).pipe(
          Effect.flatMap(attempt > MAX_RETRIES + 1 ? abandon : consume),
          Effect.provide(context),
          Effect.exit,
        );

      /** One round of everything due; true if something was. */
      const step = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const messages = yield* Ref.modify(queue.messages, (all) => [
          all.filter(({ at }) => at <= now),
          all.filter(({ at }) => at > now),
        ]);
        for (const message of messages) {
          const exit = yield* handle(message);
          if (exit._tag === "Failure") {
            // After the last one, to the dead-letter queue.
            const at = now + retryDelaySeconds(message.attempt) * 1000;
            yield* Ref.update(queue.messages, (all) => [...all, { ...message, at, attempt: message.attempt + 1 }]);
          }
        }
        const alarmed = yield* sessions.alarms;
        return alarmed || messages.length > 0;
      });

      const until = (what: string, done: Effect.Effect<boolean>) =>
        Effect.gen(function* () {
          const started = performance.now();
          while (!(yield* done)) {
            yield* step;
            yield* breathe;
            if (performance.now() - started > PATIENCE_MS) {
              const state = [...logs.slice(-30), yield* sessions.dump, JSON.stringify(yield* Ref.get(queue.messages))];
              throw new Error(`timed out waiting for ${what}\n${state.join("\n").slice(-6000)}`);
            }
          }
        });

      const settled = Effect.gen(function* () {
        for (let quiet = 0; quiet < 25; ) {
          quiet = (yield* step) || !(yield* working.idle) ? 0 : quiet + 1;
          yield* breathe;
        }
      });

      return World.of({
        slack: options.slack,
        github: options.github,
        linear: options.linear,
        settings,
        privateKey: options.privateKey,
        fetch: (path, init) =>
          Effect.gen(function* () {
            const response = yield* edge(new Request(`${PUBLIC_URL}${path}`, init));
            const text = yield* Effect.promise(() => response.clone().text());
            yield* Ref.update(answers, (all) => [...all, `${JSON.stringify([...response.headers])} ${text}`]);
            return response;
          }),
        until,
        settled,
        pass: (duration) =>
          Effect.gen(function* () {
            const end = (yield* Clock.currentTimeMillis) + Duration.toMillis(duration);
            yield* settled;
            for (;;) {
              const now = yield* Clock.currentTimeMillis;
              if (now >= end) return;
              const alarm = Option.getOrElse(yield* sessions.nextAlarm, () => end);
              const message = Math.min(...(yield* Ref.get(queue.messages)).map(({ at }) => at), end);
              yield* TestClock.adjust(Math.max(1, Math.min(end, alarm, message) - now));
              yield* settled;
            }
          }),
        failQueue: (n) => Ref.set(queue.failures, n),
        queued: Ref.get(queue.messages).pipe(Effect.map((all) => all.length)),
        everything: Effect.gen(function* () {
          const { slack, github, linear } = options;
          return [
            yield* sessions.dump,
            yield* tenants.dump,
            ...logs,
            ...(yield* Ref.get(answers)),
            ...(yield* boardListener.received),
            JSON.stringify((yield* Ref.get(queue.messages)).concat(yield* Ref.get(queue.taken))),
            JSON.stringify([slack.state.messages, slack.state.calls, slack.state.responses]),
            JSON.stringify([github.state.comments, github.state.checkRuns, github.state.pulls]),
            JSON.stringify([linear.state.activities.map(({ content }) => content), linear.state.sessionUpdates.map(({ input }) => input)]),
          ].join("\n");
        }),
      });
    }),
  );

class Queueing extends Context.Service<
  Queueing,
  {
    readonly messages: Ref.Ref<ReadonlyArray<Queued>>;
    readonly taken: Ref.Ref<ReadonlyArray<Queued>>;
    readonly failures: Ref.Ref<number>;
  }
>()("test/Queueing") {}

const layerQueueing = Layer.effect(
  Queueing,
  Effect.gen(function* () {
    return {
      messages: yield* Ref.make<ReadonlyArray<Queued>>([]),
      taken: yield* Ref.make<ReadonlyArray<Queued>>([]),
      failures: yield* Ref.make(0),
    };
  }),
);

const layerSink = Layer.effect(
  WebhookSink,
  Effect.gen(function* () {
    const { messages, taken, failures } = yield* Queueing;
    return WebhookSink.of({
      send: (message) =>
        Effect.gen(function* () {
          const failing = yield* Ref.modify(failures, (n) => [n > 0, Math.max(0, n - 1)]);
          if (failing) return yield* new QueueUnavailable({ message: "down" });
          const body = yield* Effect.orDie(Schema.encodeEffect(Schema.fromJsonString(QueuedEvent))(message));
          const entry = { body, at: yield* Clock.currentTimeMillis, attempt: 1 };
          yield* Ref.update(messages, (all) => [...all, entry]);
          yield* Ref.update(taken, (all) => [...all, entry]);
        }),
    });
  }),
);

/** The client, through the Worker's own routes. */
const layerClient = layerSortieClient({ baseUrl: PUBLIC_URL, key: KEY }).pipe(
  Layer.provide(
    Layer.effect(
      HttpClient.HttpClient,
      Effect.map(World, ({ fetch }) =>
        HttpClient.make((request, url) =>
          HttpClientRequest.toWeb(request).pipe(
            Effect.orDie,
            Effect.flatMap((web) =>
              Effect.promise(async () => ({
                method: web.method,
                headers: web.headers,
                ...(web.method === "GET" ? {} : { body: await web.text() }),
              })),
            ),
            Effect.flatMap((init) => fetch(`${url.pathname}${url.search}`, init)),
            Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
          ),
        ),
      ),
    ),
  ),
);

const layerWorld = (overrides: Readonly<Record<string, string>>, logs: ReadonlyArray<string>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const options = yield* servers;
      const settings = yield* settingsOf(options, overrides);
      const registries = Layer.mergeAll(
        layerAgentRegistryTest(agents),
        layerMcpServers([
          { name: board, description: "Board", auth: { _tag: "Session" }, denyTools: [] },
        ]),
      );
      const hosts = layerSandboxReady.pipe(
        Layer.provideMerge(layerVms(options.root)),
        Layer.provideMerge(Layer.mergeAll(layerSessions({ settings, environments }), layerClaude)),
        Layer.provideMerge(Layer.mergeAll(layerTenants(settings), layerHttp, registries)),
        Layer.provideMerge(layerBoard(KEY)),
      );
      const edge = Layer.unwrap(
        Effect.gen(function* () {
          const { lookup: sessions } = yield* Sessions;
          const { lookup: tenants } = yield* Tenants;
          const stubs = Layer.mergeAll(
            Layer.succeed(Rpc.Sessions, { get: sessions }),
            Layer.succeed(Rpc.Tenants, { get: tenants }),
          );
          // As the Linear install flow leaves it.
          yield* tenants("linear", ORG).saveInstall({ grant: { accessToken: SECRETS.linearToken }, tenantName: "Acme" });
          return layerEdge.pipe(
            Layer.provideMerge(
              Layer.mergeAll(layerRescueMemory(), layerSink, Layer.succeed(BoatKey, { expiresAt: Option.none() })),
            ),
            Layer.provideMerge(layerControlPlane(settings, layerSlackThreads.pipe(Layer.provide(stubs)))),
            Layer.provideMerge(stubs),
          );
        }),
      );
      return layerClient.pipe(
        Layer.provideMerge(make(options, settings, logs)),
        Layer.provideMerge(edge),
        Layer.provideMerge(Layer.mergeAll(hosts, layerQueueing)),
        Layer.provideMerge(layerWorking),
      );
    }),
  );

/** Until `vms` VMs were made and every one of them is gone. */
export const ended = (vms: number) =>
  Effect.gen(function* () {
    const world = yield* World;
    const { created, live } = yield* Vms;
    yield* world.until(
      `the end of VM ${vms}`,
      Effect.all([created, live]).pipe(Effect.map(([count, left]) => count === vms && left.length === 0)),
    );
    yield* world.settled;
  });

/** What a task's requester hands to its session. */
export const TASK_BEARER = "board-task-bearer-c0ffee42";

/** In no stored record, log line, event, answer or message. */
const noSecretLeft = Effect.gen(function* () {
  const world = yield* World;
  const vms = yield* Vms;
  const everything = yield* world.everything;
  const requests = yield* vms.requests;
  const secrets = [
    ...Object.values(SECRETS),
    TASK_BEARER,
    ...requests.map(({ sessionToken }) => Redacted.value(sessionToken)),
    ...world.github.state.tokens.keys(),
    world.privateKey.split("\n")[1] ?? "",
  ];
  const found = secrets.filter((secret) => everything.includes(secret));
  if (found.length > 0) {
    const at = everything.indexOf(found[0] ?? "");
    throw new Error(`a secret got out: …${everything.slice(Math.max(0, at - 300), at + 100)}…`);
  }
});

/** One scenario in a world of its own; no secret may have got out of it. */
export const scenario = <A, E>(
  play: Effect.Effect<A, E, Services>,
  overrides: Readonly<Record<string, string>> = {},
): Promise<A> => {
  const logs: Array<string> = [];
  const logger = Logger.make((entry) => void logs.push(Bun.inspect(entry.message, { depth: 10 }), String(Bun.inspect(entry.cause, { depth: 6 }))));
  return Effect.runPromise(
    TestClock.setTime(Date.now()).pipe(
      Effect.andThen(
        play.pipe(
          Effect.tap(() => noSecretLeft),
          Effect.provide(layerWorld(overrides, logs)),
        ),
      ),
      Effect.provide(Logger.layer([logger])),
      Effect.provide(TestClock.layer()),
      Effect.scoped,
    ),
  );
};
