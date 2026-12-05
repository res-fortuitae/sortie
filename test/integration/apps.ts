/** What people do in Slack, GitHub and Linear, as the apps report it. */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
  DEFAULT_SLACK_BOT_USER,
  type GitHubEvent,
  signedAgentSessionEvent,
  signedGitHubWebhook,
  signSlackRequest,
  slackEvent,
  type SlackRequest,
  type AgentSessionEventOptions,
} from "../../apps/fakes/src/index.ts";
import { ORG, OWNER, SECRETS, World } from "./world.ts";

export interface Delivery {
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export const deliver = ({ path, headers, body }: Delivery) =>
  World.pipe(Effect.flatMap(({ fetch }) => fetch(path, { method: "POST", headers, body })));

// ── Slack ──

export const slackDelivery = (request: SlackRequest) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const headers = yield* Effect.promise(() => signSlackRequest(SECRETS.slackSigning, request, Math.floor(now / 1000)));
    return { path: "/hooks/slack", headers, body: request.body } satisfies Delivery;
  });

export interface Said {
  readonly text: string;
  readonly user?: string;
  readonly thread?: string;
  readonly channel?: string;
}

/** A message in a channel; `ts` is Slack's. */
export const post = ({ text, user = OWNER.slack, thread, channel = "C1" }: Said) =>
  Effect.gen(function* () {
    const { slack } = yield* World;
    const response = yield* Effect.promise(() =>
      fetch(`${slack.url}/__fake/messages`, {
        method: "POST",
        body: JSON.stringify({ channel, user, text, ...(thread === undefined ? {} : { thread_ts: thread }) }),
      }),
    );
    const { ts } = yield* Effect.promise(async () => (await response.json()) as { ts: string });
    const event = { user, text, ts, channel, event_ts: ts, ...(thread === undefined ? {} : { thread_ts: thread }) };
    return {
      ts,
      mention: yield* slackDelivery(slackEvent({ type: "app_mention", ...event })),
      message: yield* slackDelivery(slackEvent({ type: "message", channel_type: "channel", ...event })),
    };
  });

export const MENTION = `<@${DEFAULT_SLACK_BOT_USER}>`;

export const inThread = (thread: string) =>
  World.pipe(Effect.map(({ slack }) => slack.state.messages.filter((m) => m.thread_ts === thread && m.bot_id !== undefined)));

// ── GitHub, Linear ──

export const gitHubDelivery = (event: GitHubEvent) =>
  Effect.promise(() => signedGitHubWebhook(SECRETS.githubWebhook, event)).pipe(
    Effect.map((signed): Delivery => ({ path: "/hooks/github", ...signed })),
  );

export const linearDelivery = (options: Omit<AgentSessionEventOptions, "organizationId" | "now"> & { readonly repository?: string | null }) =>
  Effect.gen(function* () {
    const { repository = "acme/sample", ...eventOptions } = options;
    const { linear } = yield* World;
    const labels = linear.state.issueLabels.get("issue_eng-1") ?? [];
    if (repository !== null && !labels.some((label) => label.startsWith("repo:"))) linear.state.issueLabels.set("issue_eng-1", [...labels, `repo:${repository}`]);
    const now = yield* Clock.currentTimeMillis;
    const signed = yield* Effect.promise(() => signedAgentSessionEvent(SECRETS.linearWebhook, { ...eventOptions, organizationId: ORG, now }));
    return { path: "/hooks/linear", ...signed } satisfies Delivery;
  });
