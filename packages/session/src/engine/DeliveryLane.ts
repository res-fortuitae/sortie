/** Events to the integration that asked, in order, at least once. */
import { EventOutbox, Integrations, type IntegrationError, reportEvent, type Reporter, type SessionEvent } from "@sortie/core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { SessionRecord } from "../Record.ts";
import { type Op, SessionCommit } from "./SessionCommit.ts";
import { SessionViews } from "./SessionViews.ts";

export const DELIVERY_TIMEOUT = "10 seconds";
/** Deliveries per pass; the alarm continues where it stopped. */
const MAX_STEPS = 200;

export class DeliveryLane extends Context.Service<DeliveryLane, { readonly run: Op<void> }>()(
  "@sortie/session/DeliveryLane",
) {}

export const layerDeliveryLane: Layer.Layer<
  DeliveryLane,
  never,
  SessionCommit | SessionViews | EventOutbox | Integrations
> = Layer.effect(
  DeliveryLane,
  Effect.gen(function* () {
    const { load } = yield* SessionCommit;
    const views = yield* SessionViews;
    const outbox = yield* EventOutbox;
    const integrations = yield* Integrations;

    /** Run `effect` apart from this fiber, so even an uninterruptible hang cannot hold the lane. */
    const apart = (effect: Effect.Effect<void, IntegrationError>) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkDetach(effect);
        const exit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption(DELIVERY_TIMEOUT));
        if (Option.isNone(exit)) yield* Effect.forkDetach(Fiber.interrupt(fiber));
        return exit;
      });

    const deliver = (record: SessionRecord, event: SessionEvent): Effect.Effect<void, IntegrationError> =>
      Effect.suspend(() => {
        const integration = integrations.get(record.source);
        if (integration === undefined) return Effect.logWarning(`no integration "${record.source}" to deliver to`);
        const context = {
          source: record.source,
          tenantId: record.tenantId,
          externalSessionId: record.externalSessionId,
          meta: record.meta,
        };
        const reporter = (): Reporter => integration.reporter(context);
        return integration.deliver?.(event, context) ?? reportEvent(reporter(), event.body);
      });

    const deliveryLane = Effect.gen(function* () {
      const state = yield* load;
      if (state === null) return;
      const { record } = state;
      for (let step = 0; step < MAX_STEPS; step++) {
        const next = yield* outbox.next;
        if (Option.isNone(next)) return;
        const event = yield* views.linked(next.value.event, record.origin);
        const exit = yield* apart(deliver(record, event));
        if (Option.isSome(exit) && Exit.isSuccess(exit.value)) {
          yield* outbox.delivered(event.seq);
          continue;
        }
        const cause = Option.isSome(exit) && Exit.isFailure(exit.value) ? exit.value.cause : undefined;
        const error = cause === undefined ? undefined : Option.getOrUndefined(Cause.findErrorOption(cause));
        if (error?.gone === true) {
          yield* outbox.close;
          return;
        }
        const message = cause === undefined ? "timed out" : (error?.message ?? Cause.pretty(cause).slice(0, 300));
        yield* Effect.logWarning(`session ${record.key}: event ${event.seq} not delivered: ${message}`);
        yield* outbox.failed(event.seq, {
          message,
          retryable: error?.retryable ?? true,
          ...(error?.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
        });
      }
    });

    return DeliveryLane.of({ run: deliveryLane });
  }),
);
