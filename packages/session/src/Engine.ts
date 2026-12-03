/**
 * The session engine: commits `Machine` transitions to the `SessionStore` and
 * performs the effects the record owes.
 *
 * Requests and runner frames only commit (short, under the lock). Everything
 * slow happens in the lanes (`engine/Lanes.ts`), driven by the alarm and, sooner, in
 * the background of the request.
 */
import type { SessionStarted, StopRequested } from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { layerAdmission } from "./engine/Admission.ts";
import { layerCleanup } from "./engine/Cleanup.ts";
import { layerRunCredentials, type SessionCredentials } from "./engine/Credentials.ts";
import { layerDeliveryLane } from "./engine/DeliveryLane.ts";
import { Lanes, layerLanes } from "./engine/Lanes.ts";
import { layerProvisioning } from "./engine/Provisioning.ts";
import { layerPullLane } from "./engine/PullLane.ts";
import { layerReclaim } from "./engine/Reclaim.ts";
import { layerRunnerLink, RunnerLink } from "./engine/RunnerLink.ts";
import { layerSandboxLane } from "./engine/SandboxLane.ts";
import { layerSessionCommit, type Op } from "./engine/SessionCommit.ts";
import {
  layerSessionRequests,
  type PromptResult,
  SessionRequests,
  type StartResult,
  type UserPrompted,
} from "./engine/SessionRequests.ts";
import { type EventPage, layerSessionViews, type SessionGrant, type SessionView, SessionViews } from "./engine/SessionViews.ts";
import type * as Machine from "./Machine.ts";

export type { SessionCredentials } from "./engine/Credentials.ts";
export { DELIVERY_TIMEOUT } from "./engine/DeliveryLane.ts";
export { resolveRepository } from "./engine/Repository.ts";
export type { PromptResult, StartResult, UserPrompted } from "./engine/SessionRequests.ts";
export { type EventPage, MAX_EVENTS_PAGE, type SessionGrant, SessionView } from "./engine/SessionViews.ts";

export class SessionEngine extends Context.Service<
  SessionEngine,
  {
    readonly start: (event: SessionStarted, origin: string) => Op<StartResult>;
    /** `credentials` replace the session's: those of an earlier run were deleted at its end. */
    readonly prompt: (event: UserPrompted, credentials?: SessionCredentials) => Op<PromptResult>;
    readonly stop: Op<SessionView | null>;
    /** A stop from the source app: ignored when repeated, or asked before the newest message. */
    readonly requestStop: (event: StopRequested) => Op<SessionView | null>;
    /** A credential was added: try again if that is what the session lacked. */
    readonly resume: Op<SessionView | null>;
    readonly view: Op<SessionView | null>;
    /** Events with `seq > after`, oldest first; `null`: no such session. */
    readonly events: (after: number, limit: number) => Op<EventPage | null>;
    readonly authorize: (token: string) => Op<SessionGrant | null>;
    /** Record tool calls the MCP proxy decided on. */
    readonly audit: (calls: ReadonlyArray<Machine.McpCall>) => Op<void>;
    /** The runner's socket is open: resend what it has not acknowledged. */
    readonly connected: Op<void>;
    /** One text frame. Fails only when it could not be persisted; then it is not acknowledged. */
    readonly frame: (text: string) => Op<void>;
    /** Fire timers, perform owed effects, deliver events, and re-arm. Never fails. */
    readonly alarm: Effect.Effect<void>;
  }
>()("@sortie/session/SessionEngine") {}

const layerFacade = Layer.effect(
  SessionEngine,
  Effect.gen(function* () {
    const requests = yield* SessionRequests;
    const views = yield* SessionViews;
    const runner = yield* RunnerLink;
    const { alarm, waking } = yield* Lanes;
    return SessionEngine.of({
      start: (event, origin) => waking(requests.start(event, origin)),
      prompt: (event, credentials) => waking(requests.prompt(event, credentials)),
      stop: waking(requests.stop),
      requestStop: (event) => waking(requests.requestStop(event)),
      resume: waking(requests.resume),
      view: requests.view,
      events: views.events,
      authorize: requests.authorize,
      audit: (calls) => waking(requests.audit(calls)),
      connected: waking(runner.connected),
      frame: (text) => waking(runner.frame(text)),
      alarm,
    });
  }),
);

const layerSandboxWork = layerSandboxLane.pipe(
  Layer.provide(Layer.mergeAll(layerAdmission, layerProvisioning, layerReclaim, layerCleanup)),
);

export const layerSessionEngine = layerFacade.pipe(
  Layer.provide(layerLanes),
  Layer.provide(Layer.mergeAll(layerSandboxWork, layerPullLane, layerDeliveryLane, layerSessionRequests, layerRunnerLink)),
  Layer.provide(layerSessionViews),
  Layer.provide(Layer.mergeAll(layerSessionCommit, layerRunCredentials)),
);
