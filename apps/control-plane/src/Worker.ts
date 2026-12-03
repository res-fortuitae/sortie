/**
 * The control-plane Worker: HTTP (`routes/`), the runners' WebSockets
 * (`/vm/:session/ws` → SessionDO), the queue consumer (`Dispatch.ts`) and the
 * sweeper cron (`@sortie/session`).
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { SessionKey } from "@sortie/core";
import { environments } from "@sortie/environments";
import { SessionSweeps } from "@sortie/session";
import { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { bindBoatCalls, layerBoatProvider, SandboxBindings } from "./Boat.ts";
import { BoatKey } from "./BoatKey.ts";
import { abandon, consume, DEAD_LETTER_RETRIES, MAX_RETRIES, retryDelaySeconds } from "./Consumer.ts";
import { everyFewMinutes } from "./Cron.ts";
import { QueuedEvent } from "./EventSpool.ts";
import { layerRescueR2, RescueBucket } from "./Rescue.ts";
import { Sessions } from "./Rpc.ts";
import { handleRequest, layerEdge } from "./routes/index.ts";
import { layerControlPlane, layerRegistries } from "./Services.ts";
import { layerSessionDO, SessionDO } from "./SessionDO.ts";
import { SettingsConfig } from "./Settings.ts";
import { layerSessionStubs, layerTenantStubs } from "./Stubs.ts";
import { layerTenantDO, TenantDO } from "./TenantDO.ts";
import { layerSlackThreads } from "./Threads.ts";
import { layerHttpClient, requestUrl } from "./Upstream.ts";
import { QueueUnavailable, WebhookSink } from "./Webhooks.ts";

export const SWEEP_CRON = "*/5 * * * *";

/** Webhook edge → session engine. */
export const SessionEvents = Cloudflare.Queues.Queue("SessionEvents");
/** What could not be handed to its session. */
export const DeadEvents = Cloudflare.Queues.Queue("DeadEvents");

const encodeQueued = Schema.encodeEffect(QueuedEvent);

const VM_SOCKET = /^\/vm\/([A-Za-z0-9_-]+)\/ws$/;

export default Cloudflare.Worker(
  "ControlPlane",
  {
    main: import.meta.url,
    // A fixed port keeps the tunnel behind `VM_PUBLIC_URL` (→ localhost:1337) valid.
    dev: { port: 1337, strictPort: true },
  },
  Effect.gen(function* () {
    // ── construction phase ──
    const settings = yield* SettingsConfig;
    const queueResource = yield* SessionEvents;
    const deadLetterQueue = yield* DeadEvents;
    const queue = yield* Cloudflare.Queues.WriteQueue(queueResource);
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* RescueBucket);
    const sessionsNamespace = yield* SessionDO;
    const tenantsNamespace = yield* TenantDO;
    const { calls, keyExpiresAt } = yield* bindBoatCalls(environments);

    const sink = Layer.succeed(WebhookSink, {
      send: (event) =>
        // A decoded event always encodes.
        Effect.orDie(encodeQueued(event)).pipe(
          Effect.flatMap((body) => queue.send(body)),
          Effect.mapError((error) => new QueueUnavailable({ message: error.message })),
          Effect.asVoid,
          Effect.provide(RuntimeContext.phantom),
        ),
    });
    const sweeps = Layer.effect(
      SessionSweeps,
      Effect.map(Sessions, (sessions) => ({
        sweep: (key: SessionKey) =>
          sessions
            .get(key)
            .sweep()
            .pipe(Effect.catch((error) => Effect.logWarning(`sweeper: ${key} could not be reached`, error))),
      })),
    );
    const platform = Layer.mergeAll(
      layerRescueR2(bucket),
      sink,
      sweeps,
      Layer.effect(BoatKey, keyExpiresAt.pipe(Effect.map((expiresAt) => ({ expiresAt })), Effect.provide(RuntimeContext.phantom))),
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
          Layer.provideMerge(layerControlPlane(settings, layerSlackThreads.pipe(Layer.provide(layerSessionStubs(sessionsNamespace))))),
          Layer.provideMerge(
            Layer.mergeAll(
              layerHttpClient,
              layerRegistries,
              layerSessionStubs(sessionsNamespace),
              layerTenantStubs(tenantsNamespace),
            ),
          ),
        ),
      ).pipe(
        Scope.provide(Scope.makeUnsafe()),
        Effect.updateContext((_: Context.Context<never>) => ambient),
        Effect.uninterruptible,
      ),
    );

    // ── queue consumers: one message per batch, so a retry never replays others ──
    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      queueResource,
      { batchSize: 1, maxRetries: MAX_RETRIES, deadLetterQueue },
      (stream) =>
        Stream.runForEach(stream, (message) =>
          Effect.flatMap(context, (services) => Effect.provide(consume(message.body), services)).pipe(
            // The first answer about a message counts, so this one's delay does.
            Effect.catchCause((cause) =>
              Effect.logWarning(`queue: attempt ${message.attempts} failed`, cause).pipe(
                Effect.andThen(Effect.sync(() => message.retry({ delaySeconds: retryDelaySeconds(message.attempts) }))),
              ),
            ),
          ),
        ),
    );
    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      deadLetterQueue,
      { batchSize: 1, maxRetries: DEAD_LETTER_RETRIES, retryDelay: "2 minutes" },
      (stream) =>
        Stream.runForEach(stream, (message) =>
          Effect.flatMap(context, (services) => Effect.provide(abandon(message.body), services)),
        ),
    );

    // ── sweeper ──
    yield* Cloudflare.Workers.cron(SWEEP_CRON, () =>
      Effect.flatMap(context, (services) => Effect.provide(everyFewMinutes, services)),
    );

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
        layerSessionDO,
        layerTenantDO,
        Cloudflare.Queues.WriteQueueBinding,
        Cloudflare.Queues.EventSourceLive,
        Cloudflare.Workers.CronEventSourceLive,
        Cloudflare.R2.ReadWriteBucketBinding,
        SandboxBindings,
      ),
    ),
  ),
);
