/**
 * The HTTP API as an `Integration`: it only delivers. Requests arrive at `/v1`
 * (`layerHttpApi`), never as webhooks.
 */
import {
  type HttpSettings,
  type Ids,
  type Integration,
  IntegrationError,
  InvalidWebhook,
  type Reporter,
} from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as HttpClient from "effect/http/HttpClient";
import { makeDeliver } from "./Callback.ts";
import { SOURCE } from "./Handlers.ts";

export class HttpIntegration extends Context.Service<HttpIntegration, Integration>()("HttpIntegration") {}

/** An unsequenced message has no place in the contract: losing one must be visible. */
const unsequenced = Effect.fail(
  new IntegrationError({ integration: SOURCE, message: "only sequenced events are delivered", retryable: false }),
);

const reporter: Reporter = {
  thought: () => unsequenced,
  action: () => unsequenced,
  response: () => unsequenced,
  error: () => unsequenced,
  requestAuth: () => unsequenced,
  addLink: () => unsequenced,
};

export const layerHttp = (
  settings: HttpSettings,
): Layer.Layer<HttpIntegration, never, HttpClient.HttpClient | Ids> =>
  Layer.effect(
    HttpIntegration,
    Effect.map(makeDeliver(settings), (deliver) =>
      HttpIntegration.of({
        id: SOURCE,
        decode: () => Effect.fail(new InvalidWebhook({ reason: "sessions are created at /v1/sessions", code: "malformed" })),
        // The answer to the create request was the acknowledgement.
        acknowledge: () => Effect.void,
        reporter: () => reporter,
        deliver,
      }),
    ),
  );
