/**
 * The control-plane Worker: HTTP (`routes/`), the runners' WebSockets
 * (`/vm/:session/ws` → SessionDO), the queue consumer (`Dispatch.ts`) and the
 * sweeper cron (`@sortie/session`).
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import { loadSettings, QueueMessage } from "@sortie/core";
import { environments } from "@sortie/environments";
import { SessionSweeps, sweep } from "@sortie/session";
import { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { bindBoatCalls, layerBoatProvider, SandboxBindings } from "./Boat.ts";
import { dispatch } from "./Dispatch.ts";
import { layerRescueR2, RescueBucket } from "./Rescue.ts";
import { PendingStarts } from "./PendingStarts.ts";
import { Edge, handleRequest, layerEdge } from "./routes/index.ts";
import { layerControlPlane, layerRegistries } from "./Services.ts";
import SessionDO from "./SessionDO.ts";
import { sessionLookup, tenantLookup } from "./Stubs.ts";
import TenantDO from "./TenantDO.ts";
import { layerSlackThreads } from "./Threads.ts";
import { layerHttpClient, requestUrl } from "./Upstream.ts";
import { QueueUnavailable, WebhookSink } from "./Webhooks.ts";

export const SWEEP_CRON = "*/5 * * * *";

/** Webhook edge → session engine. */
export const SessionEvents = Cloudflare.Queues.Queue("SessionEvents");

const decodeMessage = Schema.decodeUnknownOption(QueueMessage);

export default Cloudflare.Worker(
  "ControlPlane",
  {
    main: import.meta.url,
    // A fixed port keeps the tunnel behind `VM_PUBLIC_URL` (→ localhost:1337) valid.
    dev: { port: 1337, strictPort: true },
  },
  Effect.gen(function* () {
    // ── construction phase ──
    const settings = yield* loadSettings;
    const queueResource = yield* SessionEvents;
    const queue = yield* Cloudflare.Queues.WriteQueue(queueResource);
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* RescueBucket);
    const sessionsNamespace = yield* SessionDO;
    const tenants = tenantLookup(yield* TenantDO);
    const sessions = sessionLookup(sessionsNamespace);
    const calls = yield* bindBoatCalls(environments);

    const sink = Layer.succeed(WebhookSink, {
      send: (message) =>
        queue.send(message).pipe(
          Effect.mapError((error) => new QueueUnavailable({ message: error.message })),
          Effect.asVoid,
          Effect.provide(RuntimeContext.phantom),
        ),
    });
    const platform = Layer.mergeAll(
      Layer.succeed(Edge, { settings, sessions, tenants }),
      layerRescueR2(bucket),
      sink,
      Layer.succeed(SessionSweeps, { sweep: (sessionKey) => sessions(sessionKey).sweep() }),
      layerBoatProvider({
        calls,
        environments: new Map(environments.map((spec) => [spec.id, spec] as const)),
        boatEnvironment: settings.boat.environment,
      }),
    );
    // Built once per isolate (installation tokens are cached inside), by the first
    // event that needs it. Never out of that event's own context: the handlers
    // would go on seeing its request. Nor may its end take the build with it.
    const ambient = yield* Effect.context<never>();
    const context = yield* Effect.cached(
      Layer.build(
        layerEdge.pipe(
          Layer.provideMerge(platform),
          Layer.provideMerge(layerControlPlane(settings, tenants, layerSlackThreads(sessions))),
          Layer.provideMerge(Layer.mergeAll(layerHttpClient, layerRegistries)),
        ),
      ).pipe(
        Scope.provide(Scope.makeUnsafe()),
        Effect.updateContext((_: Context.Context<never>) => ambient),
        Effect.uninterruptible,
      ),
    );

    // ── queue consumer: one message per batch, so a retry never replays others ──
    const consume = (body: unknown) =>
      Effect.gen(function* () {
        const message = decodeMessage(body);
        if (Option.isNone(message)) return yield* Effect.logError("dropping malformed queue message");
        return yield* dispatch(sessions, message.value).pipe(Effect.provide(yield* context));
      });
    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      queueResource,
      { batchSize: 1, maxRetries: 3, retryDelay: "5 seconds" },
      (stream) => Stream.runForEach(stream, (message) => consume(message.body)),
    );

    // ── sweeper ──
    yield* Cloudflare.Workers.cron(SWEEP_CRON, () =>
      Effect.gen(function* () {
        const services = yield* context;
        const report = yield* sweep.pipe(Effect.provide(services));
        yield* PendingStarts.pipe(
          Effect.flatMap(({ expire }) => expire),
          Effect.catchCause((cause) => Effect.logError("sweeper: expiring pending starts failed", cause)),
          Effect.provide(services),
        );
        yield* Effect.logInfo(
          `sweeper: ${report.registered} registered, ${report.deleted.length} deleted, ${report.confirmed} confirmed`,
        );
      }),
    );

    const VM_SOCKET = /^\/vm\/([A-Za-z0-9_-]+)\/ws$/;
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const key = VM_SOCKET.exec(requestUrl(request).pathname)?.[1];
        if (key === undefined) return yield* handleRequest.pipe(Effect.provide(yield* context));
        return request.headers["upgrade"]?.toLowerCase() === "websocket"
          ? yield* sessionsNamespace.getByName(key).fetch(request)
          : HttpServerResponse.text("expected websocket upgrade", { status: 426 });
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.Queues.WriteQueueBinding,
        Cloudflare.Queues.EventSourceLive,
        Cloudflare.Workers.CronEventSourceLive,
        Cloudflare.R2.ReadWriteBucketBinding,
        SandboxBindings,
      ),
    ),
  ),
);
