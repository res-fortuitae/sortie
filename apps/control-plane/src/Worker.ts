/**
 * The control-plane Worker.
 *
 *   POST /hooks/:integration     verify + decode → acknowledge (SessionStarted) → Queue
 *   GET  /vm/:sessionKey/ws      runner control channel → SessionDO (hibernatable WS)
 *   *    /git/:key/:owner/:repo.git/…   git smart-HTTP proxy
 *   *    /llm/:key/v1/…          Anthropic proxy
 *   GET  /integrations/:id/install|callback, /settings, /github/callback   pages
 *   GET  /health
 *
 * Queue consumer: `QueueMessage` → SessionDO `start` / `prompt` / `stop`
 * (retried up to 3 times). Cron `*\/5 * * * *`: the Boat sandbox sweeper.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import { InboundEvent, Integrations, loadSettings, QueueMessage, sessionKey } from "@sortie/core";
import type { InboundRequest } from "@sortie/core";
import { environments } from "@sortie/environments";
import { GitHub } from "@sortie/github";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { handleGit, isGitPath } from "./GitProxy.ts";
import { trimOrigin } from "./Links.ts";
import { handleLlm, isLlmPath } from "./LlmProxy.ts";
import { bindSweeperSandboxOps, SandboxBindings, type SweeperSandboxOps } from "./Sandboxes.ts";
import { handlePages, isPagePath } from "./Pages.ts";
import RegistryDO from "./RegistryDO.ts";
import SessionDO from "./SessionDO.ts";
import { ControlPlaneServices } from "./Services.ts";
import { registryStub, sessionLookup, tenantLookup } from "./Stubs.ts";
import { sweep, SWEEP_CRON } from "./Sweeper.ts";
import TenantDO from "./TenantDO.ts";
import { requestHeaders, requestUrl } from "./Upstream.ts";

/** Integrations must acknowledge within their app's deadline (Linear: 10s). */
export const ACKNOWLEDGE_TIMEOUT = "4 seconds";

/** Webhook edge → session engine. */
export const SessionEvents = Cloudflare.Queues.Queue("SessionEvents");

const json = (body: unknown, status = 200) =>
  HttpServerResponse.text(JSON.stringify(body), { status, contentType: "application/json" });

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
    const sessionsNamespace = yield* SessionDO;
    const tenants = tenantLookup(yield* TenantDO);
    const registry = registryStub(yield* RegistryDO);
    const sessions = sessionLookup(sessionsNamespace);
    const sweepers: Array<{ readonly id: string; readonly ops: SweeperSandboxOps }> = [];
    for (const spec of environments) sweepers.push({ id: spec.id, ops: yield* bindSweeperSandboxOps(spec) });

    // Integrations + GitHub, built once per isolate (installation tokens are
    // cached inside the GitHub layer).
    const services = ControlPlaneServices(settings, tenants);
    const context = yield* Effect.cached(Layer.build(services).pipe(Scope.provide(Scope.makeUnsafe())));

    // ── queue consumer: one message per batch so a retry never replays others ──
    const dispatch = (body: unknown) =>
      Effect.gen(function* () {
        const decoded = Schema.decodeUnknownOption(QueueMessage)(body);
        if (Option.isNone(decoded)) {
          yield* Effect.logError("dropping malformed queue message", body);
          return;
        }
        const { event, origin } = decoded.value;
        const session = sessions(sessionKey(event));
        switch (event._tag) {
          case "SessionStarted": {
            // Enrichment (e.g. Linear labels for routing) runs here, off the
            // webhook's response deadline. It is best effort and never fails.
            const integration = Context.get(yield* context, Integrations).get(event.source);
            const enriched = integration?.enrich ? yield* integration.enrich(event) : event;
            yield* session.start(enriched, origin);
            return;
          }
          case "UserPrompted":
            yield* session.prompt(event, origin);
            return;
          case "StopRequested":
            yield* session.stop();
            return;
        }
      });

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      queueResource,
      { batchSize: 1, maxRetries: 3, retryDelay: "5 seconds" },
      (stream) => Stream.runForEach(stream, (message) => dispatch(message.body)),
    );

    // ── cron sweeper ──
    yield* Cloudflare.Workers.cron(SWEEP_CRON, () =>
      sweep({ registry, sessions, environments: sweepers }).pipe(
        Effect.catchCause((cause) => Effect.logError("sweeper failed", cause)),
      ),
    );

    // ── webhooks ──
    const webhook = (id: string, request: HttpServerRequest, origin: string) =>
      Effect.gen(function* () {
        const integrations = Context.get(yield* context, Integrations);
        const integration = integrations.get(id);
        if (!integration) return json({ error: `unknown integration ${id}` }, 404);
        const inbound: InboundRequest = {
          method: request.method,
          url: requestUrl(request),
          headers: requestHeaders(request),
          body: yield* request.text.pipe(Effect.orElseSucceed(() => "")),
        };
        const decoded = yield* integration.decode(inbound).pipe(Effect.result);
        if (decoded._tag === "Failure") {
          yield* Effect.logWarning(`rejected ${id} webhook: ${decoded.failure.reason}`);
          return json({ error: decoded.failure.reason }, 401);
        }
        yield* Effect.forEach(
          decoded.success,
          (event: InboundEvent) =>
            Effect.gen(function* () {
              if (event._tag === "SessionStarted") {
                yield* integration.acknowledge(event).pipe(
                  Effect.timeout(ACKNOWLEDGE_TIMEOUT),
                  Effect.catchCause((cause) => Effect.logWarning(`acknowledge failed for ${sessionKey(event)}`, cause)),
                );
              }
              yield* queue.send({ event, origin } satisfies QueueMessage);
            }),
          { concurrency: "unbounded", discard: true },
        );
        return json({ accepted: decoded.success.length });
      });

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = requestUrl(request);
        const origin = trimOrigin(Option.getOrElse(settings.publicUrl, () => url.origin));
        const path = url.pathname;

        if (path === "/health") return HttpServerResponse.text("ok");

        const hook = /^\/hooks\/([A-Za-z0-9_-]+)$/.exec(path);
        if (hook?.[1]) {
          if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
          return yield* webhook(hook[1], request, origin);
        }

        const vm = /^\/vm\/([A-Za-z0-9_-]+)\/ws$/.exec(path);
        if (vm?.[1]) {
          if (request.headers["upgrade"]?.toLowerCase() !== "websocket") {
            return HttpServerResponse.text("expected websocket upgrade", { status: 426 });
          }
          return yield* sessionsNamespace.getByName(vm[1]).fetch(request);
        }

        const ctx = yield* context;
        const github = Context.get(ctx, GitHub);
        if (isGitPath(path)) return yield* handleGit({ sessions, tenants, github }, request);
        if (isLlmPath(path)) {
          return yield* handleLlm({ sessions, tenants, apiUrl: settings.anthropic.apiUrl }, request);
        }
        if (isPagePath(path)) {
          return yield* handlePages(
            { settings, integrations: Context.get(ctx, Integrations), tenants, sessions, github },
            request,
          );
        }
        return HttpServerResponse.text("not found", { status: 404 });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("request failed", cause).pipe(
            Effect.as(HttpServerResponse.text("internal error", { status: 500 })),
          ),
        ),
      ),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.Queues.WriteQueueBinding,
        Cloudflare.Queues.EventSourceLive,
        Cloudflare.Workers.CronEventSourceLive,
        SandboxBindings,
      ),
    ),
  ),
);
