/**
 * Board bridge process: a private Board (Postgres) for the owner, a durable feature coordinator, and a public
 * machine gateway. Configuration comes only from environment variables (see Config.ts); no file is loaded.
 *
 *   node --experimental-strip-types src/main.ts
 */
import { layerSortieClient, SortieClient } from "@sortie/client";
import { board } from "@vercel/board";
import { postgres } from "@vercel/board/backend-postgres";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { FetchHttpClient } from "effect/http";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { filesystemBlob } from "./Blob.ts";
import { parseConfig } from "./Config.ts";
import { makeEngine } from "./Engine.ts";
import { privateHandler, publicHandler } from "./Gateway.ts";
import { MOUNT, ownerAuthenticate, type OwnerPolicy } from "./Identity.ts";
import { makeLinks } from "./Links.ts";
import { initializeBoardTimers } from "./Scheduler.ts";
import { slackInbox, slackPoster, slackStatusPoster, type SlackDeps } from "./Slack.ts";
import { policyFor } from "./Prompt.ts";
import { fromClient } from "./Sortie.ts";
import { makeStore } from "./Store.ts";
import { join } from "node:path";
import * as Redacted from "effect/Redacted";
import { makeLinearBridge, readLinearBridgeConfig } from "./LinearBridge.ts";
import { decodePrivateKeyBase64, makeGitHub, unconfiguredGitHub, type GitHubPort } from "./GitHub.ts";

const BODY_LIMIT = 1024 * 1024;

const serve = (server: Server, handler: (request: Request) => Promise<Response>, origin: string) => {
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const controller = new AbortController();
      res.on("close", () => controller.abort());
      try {
        let body: Uint8Array<ArrayBuffer> | undefined;
        if (req.method !== "GET" && req.method !== "HEAD") {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of req) {
            size += (chunk as Buffer).length;
            if (size > BODY_LIMIT) { res.writeHead(413).end(); return; }
            chunks.push(chunk as Buffer);
          }
          body = new Uint8Array(Buffer.concat(chunks));
        }
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers.set(key, value);
          else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
        }
        const response = await handler(new Request(`${origin}${req.url ?? "/"}`, {
          method: req.method ?? "GET", headers, signal: controller.signal,
          ...(body !== undefined && body.length > 0 ? { body } : {}),
        }));
        const out: Record<string, string> = {};
        response.headers.forEach((value, key) => { if (key !== "set-cookie") out[key] = value; });
        const cookies = response.headers.getSetCookie();
        res.writeHead(response.status, cookies.length > 0 ? { ...out, "set-cookie": cookies } : out);
        if (response.body !== null) {
          try { for await (const chunk of response.body) res.write(chunk); } catch { /* The client went away. */ }
        }
        res.end();
      } catch {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    })();
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 20_000;
};

const listen = (server: Server, port: number, host: string) =>
  new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => { server.off("error", fail); done(); });
  });

const main = async () => {
  const parsed = parseConfig(process.env);
  if (!parsed.ok) {
    console.error(`board: invalid configuration. missing: [${parsed.missing.join(", ")}] invalid: [${parsed.invalid.join(", ")}]`);
    process.exit(78);
  }
  const { config } = parsed;
  const policy: OwnerPolicy = { ownerLogin: config.ownerLogin, privateHost: config.privateHost, privateUrl: config.privateUrl };

  const coordinatorPool = new Pool({ connectionString: Redacted.value(config.coordinatorDatabaseUrl), max: 8 });
  const boardPool = new Pool({ connectionString: Redacted.value(config.boardDatabaseUrl), max: 10 });
  for (const pool of [coordinatorPool, boardPool]) pool.on("error", (error: Error) => console.error(`board: idle database client error (${error.name})`));

  const team = board({
    backend: postgres({ pool: boardPool, blob: filesystemBlob(join(config.directory, "attachments")), autoMigrate: true }),
    url: `${config.privateUrl}${MOUNT}`,
    basePath: MOUNT,
    authenticate: ownerAuthenticate(policy),
  });

  // Rows from the fixed-pipeline coordinator are upgraded on read with the deployment's default policy.
  const store = makeStore(coordinatorPool, { policy: policyFor(config, null) });
  const links = makeLinks(coordinatorPool);
  await Effect.runPromise(store.initialize);
  await Effect.runPromise(links.initialize);
  await team.channels({ limit: 1 }); // Applies Board's schema and proves the database is usable.
  await team.createChannel(config.intakeChannel);
  await initializeBoardTimers(team);

  const runtime = ManagedRuntime.make(
    layerSortieClient({ baseUrl: config.sortie.url, key: { id: config.sortie.keyId, secret: config.sortie.secret } }).pipe(Layer.provide(FetchHttpClient.layer)),
  );
  const client = await runtime.runPromise(Effect.gen(function* () { return yield* SortieClient; }));
  const sortie = fromClient(client);

  // A wake during a pass is remembered, so the next pass starts at once instead of after the idle timer.
  let wakeResolve: (() => void) | null = null;
  let wakePending = false;
  const wake = () => { wakePending = true; wakeResolve?.(); };
  const slackPost = config.slack === null ? null : slackPoster(config.slack.botToken);
  let github: GitHubPort = unconfiguredGitHub;
  const appId = process.env["BOARD_GITHUB_APP_ID"];
  const installationId = process.env["BOARD_GITHUB_INSTALLATION_ID"];
  const encodedKey = process.env["BOARD_GITHUB_PRIVATE_KEY_BASE64"];
  const installationsJson = process.env["BOARD_GITHUB_INSTALLATIONS"];
  if (appId && encodedKey && (installationId || installationsJson)) {
    try {
      const privateKey = decodePrivateKeyBase64(Redacted.make(encodedKey));
      if (installationsJson) {
        const entries: unknown = JSON.parse(installationsJson);
        if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("invalid installations");
        const accounts = new Map<string, GitHubPort>();
        for (const [owner, id] of Object.entries(entries)) {
          if (!["res-fortuitae", "stvyasharma"].includes(owner.toLowerCase()) || typeof id !== "string" || !/^\d+$/.test(id)) throw new Error("invalid installation");
          accounts.set(owner.toLowerCase(), makeGitHub({ appId, installationId: id, privateKey }));
        }
        const account = (repository: string) => accounts.get(repository.split("/")[0]!.toLowerCase()) ?? unconfiguredGitHub;
        github = { pullRequest: (ref) => account(ref.repository).pullRequest(ref) };
      } else if (installationId) github = makeGitHub({ appId, installationId, privateKey });
    } catch { console.error("board: GitHub verification credentials invalid; approvals will remain blocked"); }
  }
  const slackStatus = config.slack === null ? null : slackStatusPoster(config.slack.botToken);
  const engine = makeEngine({ config, store, links, board: team, sortie, slack: slackPost, slackStatus, github, now: Date.now });
  const linearConfig = readLinearBridgeConfig(process.env);
  const linear = linearConfig === null ? null : await makeLinearBridge({
    config: linearConfig, boardConfig: config, pool: coordinatorPool, board: team, links, store, engine, wake,
  });

  const slackDeps: SlackDeps | null = config.slack === null ? null : {
    config: config.slack, ownerActor: config.ownerActor, intakeChannel: config.intakeChannel, defaultRepository: config.defaultRepository,
    board: team, links, engine, post: slackPost!, now: Date.now, wake,
  };
  if (slackDeps !== null) engine.register(slackInbox(slackDeps));
  let failedDeliveries = 0;

  const publicServer = createServer();
  const privateServer = createServer();
  serve(publicServer, publicHandler({
    callbackKey: { id: config.sortie.keyId, secret: config.sortie.secret },
    store,
    wake,
    linear,
    mcp: { secret: config.listenerSecret, store, links, board: team, researchHugoAgent: config.researchHugoAgent, researchPlannerAgent: config.researchPlannerAgent, now: Date.now },
    slack: slackDeps,
  }), config.publicUrl);
  serve(privateServer, privateHandler({
    policy, team,
    status: () => ({ ready: engine.ready(), agentsChecked: engine.checked(), missingAgents: engine.missingAgents(), failedDeliveries }),
  }), config.privateUrl);

  // The private listener is loopback only, whatever the host's firewall says. Tailscale Serve is its only caller.
  await listen(privateServer, config.privatePort, "127.0.0.1");
  await listen(publicServer, config.publicPort, "127.0.0.1");
  console.log(`board: private 127.0.0.1:${config.privatePort} (${config.privateHost}), public gateway 127.0.0.1:${config.publicPort}; slack ${config.slack === null ? "off" : "on"}`);

  const worker = `board-${randomUUID()}`;
  let stopping = false;
  let linearPending: Promise<void> | null = null;
  const linearTimer = linear === null ? null : setInterval(() => {
    if (stopping || linearPending !== null) return;
    // Its own advisory lock: never waits behind a long engine pass, and a second process cannot double-drain.
    linearPending = Effect.runPromise(store.withRuntimeLock(() => linear.pass(), "linear")).then(() => undefined)
      .catch(() => console.error("board: Linear delivery failed; retained for retry"))
      .finally(() => { linearPending = null; });
  }, 3000);
  const loop = (async () => {
    while (!stopping) {
      try {
        // One bridge instance at a time: a second process finds the lock held and idles.
        wakePending = false;
        await Effect.runPromise(store.withRuntimeLock(() => Effect.runPromise(engine.pass(worker))));
        failedDeliveries = await Effect.runPromise(links.failedDeliveries).catch(() => failedDeliveries);
      } catch (error) {
        console.error(`board: pass failed (${error instanceof Error ? error.name : "unknown"})`);
      }
      if (wakePending || stopping) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 30_000);
        wakeResolve = () => { clearTimeout(timer); resolve(); };
      });
      wakeResolve = null;
    }
  })();

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    if (linearTimer !== null) clearInterval(linearTimer);
    wake();
    publicServer.close();
    privateServer.close();
    await Promise.race([Promise.all([loop, linearPending]), new Promise((resolve) => setTimeout(resolve, 10_000))]);
    await runtime.dispose().catch(() => undefined);
    await coordinatorPool.end().catch(() => undefined);
    await boardPool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
};

main().catch((error: unknown) => {
  console.error(`board: failed to start (${error instanceof Error ? error.name : "unknown"})`);
  process.exit(1);
});
