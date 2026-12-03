/** Build and sign the requests Slack sends to the app. */
import { Crypto } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { randomId } from "./http.ts";
import { sendWith, type SignedWebhook } from "./send.ts";

export const DEFAULT_SLACK_TEAM = "TFAKE";
export const DEFAULT_SLACK_BOT_USER = "UFAKEBOT";

export interface SlackRequest {
  readonly body: string;
  readonly contentType: "application/json" | "application/x-www-form-urlencoded";
}

const freshId = (prefix: string) => Effect.runSync(randomId(prefix));

/** An Events API `event_callback`; resend the same value to simulate a retry. */
export const slackEvent = (
  event: Readonly<Record<string, unknown>>,
  options: { readonly teamId?: string; readonly eventId?: string; readonly botUserId?: string } = {},
): SlackRequest => {
  const teamId = options.teamId ?? DEFAULT_SLACK_TEAM;
  return {
    contentType: "application/json",
    body: JSON.stringify({
      token: "deprecated",
      team_id: teamId,
      api_app_id: "AFAKE",
      type: "event_callback",
      event_id: options.eventId ?? freshId("Ev"),
      event_time: 1_700_000_000,
      authorizations: [
        {
          enterprise_id: null,
          team_id: teamId,
          user_id: options.botUserId ?? DEFAULT_SLACK_BOT_USER,
          is_bot: true,
          is_enterprise_install: false,
        },
      ],
      event,
    }),
  };
};

const formRequest = (fields: Readonly<Record<string, string>>): SlackRequest => ({
  contentType: "application/x-www-form-urlencoded",
  body: new URLSearchParams(fields).toString(),
});

export const slackCommand = (
  fields: Readonly<Record<string, string>> & { readonly text: string; readonly response_url: string },
): SlackRequest =>
  formRequest({
    token: "deprecated",
    team_id: DEFAULT_SLACK_TEAM,
    channel_id: "CFAKE",
    user_id: "UFAKE",
    command: "/agent",
    trigger_id: freshId("trigger."),
    api_app_id: "AFAKE",
    ...fields,
  });

export const slackInteraction = (payload: Readonly<Record<string, unknown>>): SlackRequest =>
  formRequest({ payload: JSON.stringify({ trigger_id: freshId("trigger."), ...payload }) });

/** `timestamp`: epoch seconds. */
export const signSlack = (secret: string, request: SlackRequest, timestamp: number): Effect.Effect<SignedWebhook> =>
  Effect.map(Crypto.hmacSha256Hex(secret, `v0:${timestamp}:${request.body}`), (mac) => ({
    body: request.body,
    headers: {
      "content-type": request.contentType,
      "x-slack-request-timestamp": String(timestamp),
      "x-slack-signature": `v0=${mac}`,
    },
  }));

// For code that is not an effect.
export const signSlackRequest = (secret: string, request: SlackRequest, timestamp: number): Promise<Record<string, string>> =>
  Effect.runPromise(Effect.map(signSlack(secret, request, timestamp), ({ headers }) => headers));

export const sendSlackRequest = (options: {
  readonly url: string;
  readonly secret: string;
  readonly request: SlackRequest;
  /** 1–3 for Slack's retries. */
  readonly retry?: number;
}): Promise<Response> =>
  sendWith(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const signed = yield* signSlack(options.secret, options.request, Math.floor(now / 1000));
      return options.retry === undefined
        ? signed
        : {
            ...signed,
            headers: { ...signed.headers, "x-slack-retry-num": String(options.retry), "x-slack-retry-reason": "http_timeout" },
          };
    }),
    options.url,
  );
