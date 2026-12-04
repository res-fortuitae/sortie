/** Build and sign the requests Slack sends to the app. */
import { randomId } from "./http.ts";

export const DEFAULT_SLACK_TEAM = "T_FAKE";
export const DEFAULT_SLACK_BOT_USER = "U_FAKE_BOT";

export interface SlackRequest {
  readonly body: string;
  readonly contentType: "application/json" | "application/x-www-form-urlencoded";
}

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
      api_app_id: "A_FAKE",
      type: "event_callback",
      event_id: options.eventId ?? randomId("Ev"),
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
    channel_id: "C_FAKE",
    user_id: "U_FAKE",
    command: "/agent",
    trigger_id: randomId("trigger."),
    api_app_id: "A_FAKE",
    ...fields,
  });

export const slackInteraction = (payload: Readonly<Record<string, unknown>>): SlackRequest =>
  formRequest({ payload: JSON.stringify({ trigger_id: randomId("trigger."), ...payload }) });

export const signSlackRequest = async (
  secret: string,
  request: SlackRequest,
  timestamp: number,
): Promise<Record<string, string>> => {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${request.body}`));
  return {
    "content-type": request.contentType,
    "x-slack-request-timestamp": String(timestamp),
    "x-slack-signature": `v0=${Buffer.from(mac).toString("hex")}`,
  };
};

export const sendSlackRequest = async (options: {
  readonly url: string;
  readonly secret: string;
  readonly request: SlackRequest;
  /** 1–3 for Slack's retries. */
  readonly retry?: number;
}): Promise<Response> =>
  fetch(options.url, {
    method: "POST",
    headers: {
      ...(await signSlackRequest(options.secret, options.request, Math.floor(Date.now() / 1000))),
      ...(options.retry ? { "x-slack-retry-num": String(options.retry), "x-slack-retry-reason": "http_timeout" } : {}),
    },
    body: options.request.body,
  });
