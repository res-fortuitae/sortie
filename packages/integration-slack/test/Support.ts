import { AgentName, Crypto, IntegrationError, layerTriggerAllowlist, sessionKey } from "@sortie/core";
import type { InboundRequest, Integration, SessionEvent, SessionEventBody, SessionRef, TriggerAllowlist } from "@sortie/core";
import { layerAgentRegistryTest, makeAgentBundle } from "@sortie/testing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { layerSlack, SlackIntegration, SlackThreads } from "../src/index.ts";
import type { SlackThread } from "../src/index.ts";
import { fakeHttp, json } from "./FakeHttp.ts";
import type { Captured, Handler } from "./FakeHttp.ts";

export const SECRET = "8f742231b10e8888abcd99yyyzzz85a5";
export const TEAM = "T1";
export const OWNER = "UOWNER";
export const BOT = "UBOT";
export const NOW = 1_700_000_000_000;

const ownerSettings = (teamIds: ReadonlyArray<string>, userIds: ReadonlyArray<string>) => ({
  linear: { organizationIds: [], userIds: [] },
  slack: { teamIds, userIds },
  github: { userIds: [], repositoryIds: [], installationIds: [] },
  http: { userIds: [] },
});

export const layerThreads = (initial: ReadonlyArray<readonly [string, string]> = [], broken = false) =>
  Layer.effect(
    SlackThreads,
    Effect.gen(function* () {
      const open = yield* Ref.make<ReadonlyMap<string, SlackThread>>(
        new Map(initial.map(([id, startedBy]) => [sessionKey(ref(id)), { startedBy }])),
      );
      return SlackThreads.of({
        open: (r, thread) => Ref.update(open, (map) => new Map(map).set(sessionKey(r), thread)),
        find: (r) =>
          broken
            ? Effect.fail(new IntegrationError({ integration: "slack", message: "down" }))
            : Ref.get(open).pipe(Effect.map((map) => Option.fromNullishOr(map.get(sessionKey(r))))),
      });
    }),
  );

export const ref = (externalSessionId: string): SessionRef => ({ source: "slack", tenantId: TEAM, externalSessionId });

export const ok: Handler = (request) =>
  request.url.includes("conversations.replies")
    ? json({ ok: true, messages: [] })
    : json({ ok: true, ts: "1700000001.000100", channel: "C1" });

export interface Options {
  readonly handler?: Handler;
  readonly teamIds?: ReadonlyArray<string>;
  readonly userIds?: ReadonlyArray<string>;
  readonly threads?: ReadonlyArray<readonly [string, string]>;
  readonly brokenThreads?: boolean;
}

export const run = async <A, E>(
  f: (slack: Integration) => Effect.Effect<A, E, TestClock.TestClock | never>,
  options: Options = {},
) => {
  const http = fakeHttp(options.handler ?? ok);
  const teamIds = options.teamIds ?? [TEAM];
  const deps: Layer.Layer<TriggerAllowlist> = layerTriggerAllowlist(ownerSettings(teamIds, options.userIds ?? [OWNER]));
  const layer = layerSlack(
    { botToken: Redacted.make("xoxb-secret"), signingSecret: Redacted.make(SECRET), apiUrl: "http://slack.test/api" },
    { teamIds },
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        http.layer,
        deps,
        layerThreads(options.threads, options.brokenThreads),
        layerAgentRegistryTest([makeAgentBundle({ name: AgentName.make("coder") }), makeAgentBundle({ name: AgentName.make("reviewer") })]),
      ),
    ),
  );
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      return yield* f(yield* SlackIntegration);
    }).pipe(Effect.result, Effect.provide(Layer.provideMerge(layer, TestClock.layer()))),
  );
  return { result, requests: http.requests };
};

export const runOk = async <A, E>(f: (slack: Integration) => Effect.Effect<A, E, TestClock.TestClock>, options?: Options) => {
  const { result, requests } = await run(f, options);
  if (result._tag === "Failure") throw new Error(`unexpected failure: ${JSON.stringify(result.failure)}`);
  return { value: result.success, requests };
};

export const runErr = async <A, E>(f: (slack: Integration) => Effect.Effect<A, E, TestClock.TestClock>, options?: Options) => {
  const { result } = await run(f, options);
  if (result._tag === "Success") throw new Error("expected failure");
  return result.failure;
};

export const signed = (
  body: string,
  options: { readonly form?: boolean; readonly at?: number; readonly secret?: string; readonly headers?: Record<string, string> } = {},
): Effect.Effect<InboundRequest> =>
  Effect.gen(function* () {
    const now = options.at ?? (yield* Clock.currentTimeMillis);
    const timestamp = String(Math.floor(now / 1000));
    const signature = yield* Crypto.hmacSha256Hex(options.secret ?? SECRET, `v0:${timestamp}:${body}`);
    return {
      method: "POST",
      url: new URL("https://sortie.test/hooks/slack"),
      headers: new Headers({
        "content-type": options.form ? "application/x-www-form-urlencoded" : "application/json",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": `v0=${signature}`,
        ...options.headers,
      }),
      body,
    };
  });

export const envelope = (event: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    token: "deprecated",
    team_id: TEAM,
    api_app_id: "A1",
    type: "event_callback",
    event_id: "Ev1",
    event_time: 1_700_000_000,
    authorizations: [{ team_id: TEAM, user_id: BOT, is_bot: true, is_enterprise_install: false }],
    event,
    ...overrides,
  });

export const mention = (text: string, extra: Record<string, unknown> = {}) =>
  envelope({ type: "app_mention", user: OWNER, text, ts: "1700000000.000100", channel: "C1", event_ts: "1", ...extra });

export const message = (text: string, extra: Record<string, unknown> = {}) =>
  envelope({ type: "message", user: OWNER, text, ts: "1700000000.000100", channel: "C1", channel_type: "channel", ...extra });

export const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

export const slashFields = (text: string, extra: Record<string, string> = {}) => ({
  token: "deprecated",
  team_id: TEAM,
  channel_id: "C1",
  user_id: OWNER,
  command: "/agent",
  text,
  response_url: "http://hooks.slack.test/commands/1",
  trigger_id: "13345224609.738474920.8088",
  ...extra,
});

export const bodyOf = (request: Captured | undefined): Record<string, unknown> => JSON.parse(request?.body ?? "null");
export const calls = (requests: ReadonlyArray<Captured>, method: string) =>
  requests.filter((request) => request.url.endsWith(`/${method}`)).map(bodyOf);

export const CONTEXT = {
  ...ref("C1:1700000000.000100"),
  meta: { channel: "C1", threadTs: "1700000000.000100", messageTs: "1700000000.000100", userId: OWNER, progressTs: "1700000000.000200" },
};

export const event = (body: SessionEventBody, seq = 1): SessionEvent => ({
  sessionKey: sessionKey(CONTEXT),
  seq,
  at: NOW,
  body,
  metadata: {},
});
