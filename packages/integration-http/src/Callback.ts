/** Callback delivery: one signed, unredirected POST per event. */
import { CallbackEventFilter, type CreateSession, PublicEventJson, Signature, toPublicEvent } from "@sortie/client";
import {
  Ids,
  IntegrationError,
  isTerminalEvent,
  type ReporterContext,
  SESSION_EVENT_TYPE,
  type SessionEvent,
} from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { HttpSettings } from "./Config.ts";
import { checkOutboundUrl } from "./OutboundUrl.ts";

export const CALLBACK_TIMEOUT = Duration.seconds(10);
/** A receiver may ask for a pause, not for silence. */
export const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

const Filter = Schema.fromJsonString(Schema.Array(CallbackEventFilter));
const encodeFilter = Schema.encodeSync(Filter);
const decodeFilter = Schema.decodeOption(Filter);

/** The session `meta` that `deliver` reads back. */
export const encodeCallback = (
  callback: NonNullable<CreateSession["callback"]>,
): Readonly<Record<string, string>> => ({
  callbackUrl: callback.url,
  ...(callback.events === undefined ? {} : { callbackEvents: encodeFilter(callback.events) }),
});

/** The end of a turn or session is always sent; the filter narrows the rest. */
export const isWanted = (event: SessionEvent, filter: string | undefined): boolean => {
  if (isTerminalEvent(event.body) || event.body._tag === "TurnCompleted") return true;
  const types = filter === undefined ? Option.none() : decodeFilter(filter);
  if (Option.isNone(types)) return true;
  return types.value.includes("*") || types.value.includes(SESSION_EVENT_TYPE[event.body._tag]);
};

/** `Retry-After`: seconds or an HTTP date. */
export const parseRetryAfter = (header: string | undefined, now: number): number | undefined => {
  if (header === undefined) return undefined;
  const text = header.trim();
  const ms = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isNaN(ms) ? undefined : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
};

const fail = (message: string, details: { retryable: boolean; retryAfterMs?: number; gone?: boolean }) =>
  new IntegrationError({ integration: "http", message: `callback: ${message}`, ...details });

export const makeDeliver = (settings: HttpSettings) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const ids = yield* Ids;

    return (event: SessionEvent, context: ReporterContext): Effect.Effect<void, IntegrationError> =>
      Effect.gen(function* () {
        const callbackUrl = context.meta["callbackUrl"];
        if (callbackUrl === undefined || !isWanted(event, context.meta["callbackEvents"])) return;
        // Checked again: the host may have been removed since the session started.
        const checked = checkOutboundUrl(callbackUrl, settings.callbackHosts);
        if (Result.isFailure(checked)) return yield* fail(`refused (${checked.failure})`, { retryable: false });
        const url = checked.success;
        url.hash = "";

        const body = yield* toPublicEvent(context.externalSessionId, event).pipe(
          Effect.flatMap(Schema.encodeEffect(PublicEventJson)),
          Effect.orDie,
        );
        const signature = yield* Signature.sign(settings.keys[0], {
          method: "POST",
          target: Signature.targetOf(url),
          body,
        });
        const request = HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyText(body, "application/json"),
          HttpClientRequest.setHeaders({
            ...signature,
            [Signature.DELIVERY_HEADER]: yield* ids.deliveryId,
            [Signature.EVENT_SEQ_HEADER]: String(event.seq),
          }),
        );
        const response = yield* client.execute(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.timeout(CALLBACK_TIMEOUT),
          Effect.catchTags({
            TimeoutError: () => Effect.fail(fail("timed out", { retryable: true })),
            // The error's own message holds the URL, which may carry a token.
            HttpClientError: (error) => Effect.fail(fail(error.reason._tag, { retryable: true })),
          }),
        );
        if (response.status >= 200 && response.status < 300) return;
        if (response.status === 410) return yield* fail("HTTP 410", { retryable: false, gone: true });
        const retryAfterMs = parseRetryAfter(response.headers["retry-after"], yield* Clock.currentTimeMillis);
        return yield* fail(`HTTP ${response.status}`, {
          retryable: true,
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        });
      });
  });
