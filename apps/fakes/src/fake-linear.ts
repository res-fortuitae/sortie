/**
 * Fake Linear: the GraphQL operations the Linear integration calls, the OAuth
 * endpoints, and inspection endpoints for tests and humans.
 *
 *   POST /graphql            agentActivityCreate / agentSessionUpdate / viewer+organization / issue labels
 *   GET  /oauth/authorize    302 → redirect_uri?code=fake-code&state=…
 *   POST /oauth/token        authorization_code | refresh_token
 *   GET  /__fake/activities?sessionId=…
 *   GET  /__fake/session-updates?sessionId=…
 *   GET  /__fake/graphql     every GraphQL request received
 *   POST /__fake/rate-limit {requests}   answer the next calls with 429
 *   POST /__fake/reset
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import {
  authorized,
  bearer,
  type Fake,
  type FakeServer,
  isRecord,
  json,
  type JsonRecord,
  type ListenOptions,
  makeApp,
  parseRecord,
  randomId,
  readParams,
  route,
  startFake,
} from "./http.ts";

export const DEFAULT_LINEAR_PORT = 4101;

export interface RecordedActivity {
  readonly id: string;
  readonly sessionId: string;
  readonly content: unknown;
  readonly ephemeral: boolean;
  readonly signal?: string;
  readonly signalMetadata?: unknown;
  readonly createdAt: string;
  readonly token?: string;
}

export interface RecordedSessionUpdate {
  readonly sessionId: string;
  readonly input: unknown;
  readonly createdAt: string;
}

export interface RecordedGraphql {
  readonly query: string;
  readonly variables: unknown;
  readonly token?: string;
  readonly at: string;
}

export interface FakeLinearState {
  readonly activities: ReadonlyArray<RecordedActivity>;
  readonly sessionUpdates: ReadonlyArray<RecordedSessionUpdate>;
  readonly graphql: ReadonlyArray<RecordedGraphql>;
  /** access token → refresh token issued with it. */
  readonly tokens: Map<string, string>;
  /** Calls still to be answered with 429. */
  readonly rateLimited: number;
  /** issue id → label names served by `issue(id) { labels { nodes { name } } }` (unknown issues: none). */
  readonly issueLabels: Map<string, ReadonlyArray<string>>;
  readonly organization: { readonly id: string; readonly name: string; readonly urlKey: string };
  readonly viewer: { readonly id: string; readonly name: string; readonly email: string };
}

export interface FakeLinearOptions {
  readonly organizationId?: string;
  readonly organizationName?: string;
  /** Reject GraphQL calls without an Authorization header (default true). */
  readonly requireAuth?: boolean;
}

export type FakeLinear = FakeServer<FakeLinearState>;

const firstRecord = (...values: ReadonlyArray<unknown>): JsonRecord | undefined => values.find(isRecord);

/** Name of the first selection in the operation body, e.g. `issue` in `query { issue(id:…) {…} }`. */
const firstField = (query: string): string | undefined => {
  const body = query.slice(query.indexOf("{") + 1);
  return /^\s*(\w+)/.exec(body)?.[1];
};

const invalidInput = (message: string) =>
  json({ errors: [{ message, extensions: { type: "invalid input", code: "INPUT_ERROR", userError: true } }] });

const isText = (value: unknown): boolean => typeof value === "string" && value.length > 0;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The rules the schema documents on `AgentActivityCreateInput`. */
const activityProblem = (input: JsonRecord): string | undefined => {
  const content = input["content"];
  if (!isRecord(content)) return "content must be an object";
  const type = content["type"];
  if (input["id"] !== undefined && !(typeof input["id"] === "string" && UUID_V4.test(input["id"]))) return "id must be a UUID v4";
  if (type === "action") {
    if (!isText(content["action"]) || typeof content["parameter"] !== "string") return "action needs action and parameter";
  } else if (type === "thought" || type === "response" || type === "error" || type === "elicitation") {
    if (!isText(content["body"])) return `${type} needs a body`;
  } else return `unknown activity type ${String(type)}`;
  if (input["ephemeral"] === true && type !== "thought" && type !== "action") return "only thought and action can be ephemeral";
  const signal = input["signal"];
  if (signal === "continue" && type !== "response") return "continue needs a response";
  if ((signal === "auth" || signal === "select") && (type !== "elicitation" || !isRecord(input["signalMetadata"]))) {
    return `${signal} needs an elicitation and signalMetadata`;
  }
  return signal === undefined || ["continue", "auth", "select"].includes(String(signal)) ? undefined : `signal ${String(signal)} not allowed`;
};

const PLAN_STATUSES = ["pending", "inProgress", "completed", "canceled"];

/** The rules the schema documents on `AgentSessionUpdateInput`. */
const sessionUpdateProblem = (input: JsonRecord): string | undefined => {
  const plan = input["plan"];
  if (plan !== undefined && plan !== null) {
    if (!Array.isArray(plan) || plan.length < 1 || plan.length > 100) return "plan must have 1 to 100 entries";
    const valid = plan.every(
      (entry) => isRecord(entry) && Object.keys(entry).length === 2 && isText(entry["content"]) && PLAN_STATUSES.includes(String(entry["status"])),
    );
    if (!valid) return "plan entries need exactly content and status";
  }
  if (input["externalUrls"] !== undefined && (input["addedExternalUrls"] !== undefined || input["removedExternalUrls"] !== undefined)) {
    return "externalUrls cannot be combined with addedExternalUrls or removedExternalUrls";
  }
  return undefined;
};

const isoNow = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

const initial = (options: FakeLinearOptions): FakeLinearState => ({
  activities: [],
  sessionUpdates: [],
  graphql: [],
  tokens: new Map(),
  rateLimited: 0,
  issueLabels: new Map(),
  organization: {
    id: options.organizationId ?? "org_fake",
    name: options.organizationName ?? "Acme (fake)",
    urlKey: "acme",
  },
  viewer: { id: "app_user_fake", name: "Coding Agent", email: "agent@fake.linear.app" },
});

const makeFakeLinear = (options: FakeLinearOptions) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(initial(options));
    const update = (change: (current: FakeLinearState) => Partial<FakeLinearState>) =>
      Ref.update(state, (current) => ({ ...current, ...change(current) }));
    const requireAuth = options.requireAuth ?? true;

    const createActivity = (variables: JsonRecord, token: string | undefined) =>
      Effect.gen(function* () {
        const input = firstRecord(variables["input"], variables) ?? {};
        const rejected = activityProblem(input);
        if (rejected) return invalidInput(rejected);
        const sessionId = typeof input["agentSessionId"] === "string" ? input["agentSessionId"] : "";
        if (!sessionId) return json({ errors: [{ message: "agentSessionId is required" }] });
        const activity: RecordedActivity = {
          id: typeof input["id"] === "string" ? input["id"] : yield* randomId("activity_"),
          sessionId,
          content: input["content"],
          ephemeral: input["ephemeral"] === true,
          createdAt: yield* isoNow,
          ...(typeof input["signal"] === "string" ? { signal: input["signal"] } : {}),
          ...(input["signalMetadata"] !== undefined ? { signalMetadata: input["signalMetadata"] } : {}),
          ...(token ? { token } : {}),
        };
        const added = yield* Ref.modify(state, (current) =>
          current.activities.some(({ id }) => id === activity.id)
            ? [false, current]
            : [true, { ...current, activities: [...current.activities, activity] }],
        );
        if (!added) return invalidInput("Entity already exists");
        yield* Effect.logInfo(`[fake-linear] activity ${sessionId}: ${JSON.stringify(activity.content).slice(0, 200)}`);
        return json({ data: { agentActivityCreate: { success: true, agentActivity: { id: activity.id } } } });
      });

    const updateSession = (variables: JsonRecord) =>
      Effect.gen(function* () {
        const id = typeof variables["id"] === "string" ? variables["id"] : "";
        const input = firstRecord(variables["input"]) ?? {};
        const rejected = sessionUpdateProblem(input);
        if (rejected) return invalidInput(rejected);
        const createdAt = yield* isoNow;
        yield* update(({ sessionUpdates }) => ({ sessionUpdates: [...sessionUpdates, { sessionId: id, input, createdAt }] }));
        return json({ data: { agentSessionUpdate: { success: true, agentSession: { id } } } });
      });

    const operation = (query: string, variables: JsonRecord, token: string | undefined) =>
      Effect.gen(function* () {
        const { issueLabels, viewer, organization } = yield* Ref.get(state);
        if (query.includes("agentActivityCreate")) return yield* createActivity(variables, token);
        if (query.includes("agentSessionUpdate")) return yield* updateSession(variables);
        if (/\bissue\s*\(/.test(query)) {
          const id = typeof variables["id"] === "string" ? variables["id"] : "";
          return json({ data: { issue: { id, labels: { nodes: (issueLabels.get(id) ?? []).map((name) => ({ name })) } } } });
        }
        if (/\b(viewer|organization)\b/.test(query)) {
          return json({
            data: {
              ...(/\bviewer\b/.test(query) ? { viewer } : {}),
              ...(/\borganization\b/.test(query) ? { organization } : {}),
            },
          });
        }
        // Anything else: succeed generically so new calls don't hard-fail locally.
        const field = firstField(query) ?? "unknown";
        yield* Effect.logWarning(`[fake-linear] unhandled GraphQL operation "${field}"`);
        return json({ data: { [field]: { success: true } } });
      });

    const takeRateLimit = Ref.modify(state, (current) =>
      current.rateLimited > 0 ? [true, { ...current, rateLimited: current.rateLimited - 1 }] : [false, current],
    );

    const app = yield* makeApp(
      [
        route("POST", "/graphql", ({ request }) =>
          Effect.gen(function* () {
            const token = bearer(request);
            const payload = parseRecord(yield* request.text);
            if (Option.isNone(payload)) return json({ errors: [{ message: "Body is not valid JSON" }] }, 400);
            const query = typeof payload.value["query"] === "string" ? payload.value["query"] : "";
            const variables = isRecord(payload.value["variables"]) ? payload.value["variables"] : {};
            const at = yield* isoNow;
            yield* update(({ graphql }) => ({ graphql: [...graphql, { query, variables, at, ...(token ? { token } : {}) }] }));
            if (requireAuth && !token) {
              return json(
                {
                  errors: [
                    { message: "Authentication required, not authenticated", extensions: { code: "AUTHENTICATION_ERROR" } },
                  ],
                },
                401,
              );
            }
            if (yield* takeRateLimit) {
              return json({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED", type: "ratelimited" } }] }, 429, {
                "retry-after": "1",
                "x-ratelimit-requests-limit": "5000",
                "x-ratelimit-requests-remaining": "0",
                "x-ratelimit-requests-reset": String((yield* Clock.currentTimeMillis) + 1000),
              });
            }
            return yield* operation(query, variables, token);
          }),
        ),
        route("GET", "/oauth/authorize", ({ url }) => {
          const redirectUri = url.searchParams.get("redirect_uri");
          return Effect.succeed(
            redirectUri ? authorized(redirectUri, "fake-code", url.searchParams.get("state")) : json({ error: "missing redirect_uri" }, 400),
          );
        }),
        route("POST", "/oauth/token", ({ request }) =>
          Effect.gen(function* () {
            const params = yield* readParams(request);
            const grant = params["grant_type"];
            if (grant !== "authorization_code" && grant !== "refresh_token") return json({ error: "unsupported_grant_type" }, 400);
            const needed = grant === "authorization_code" ? "code" : "refresh_token";
            if (!params[needed]) return json({ error: "invalid_grant", error_description: `missing ${needed}` }, 400);
            const accessToken = yield* randomId("lin_oauth_fake_");
            const refreshToken = yield* randomId("lin_refresh_fake_");
            yield* update(({ tokens }) => ({ tokens: new Map(tokens).set(accessToken, refreshToken) }));
            return json({
              access_token: accessToken,
              token_type: "Bearer",
              expires_in: 86400,
              refresh_token: refreshToken,
              // Requested comma-separated (`scope=read,write`), returned space-separated
              // (`"scope": "read write"`): https://linear.app/developers/oauth-2-0-authentication
              scope: (params["scope"] ?? "read,write,app:assignable,app:mentionable").split(/[\s,]+/).filter(Boolean).join(" "),
            });
          }),
        ),
        route("GET", "/__fake/activities", ({ url }) =>
          Effect.map(Ref.get(state), ({ activities }) => json(ofSession(activities, url.searchParams.get("sessionId")))),
        ),
        route("GET", "/__fake/session-updates", ({ url }) =>
          Effect.map(Ref.get(state), ({ sessionUpdates }) => json(ofSession(sessionUpdates, url.searchParams.get("sessionId")))),
        ),
        route("GET", "/__fake/graphql", () => Effect.map(Ref.get(state), ({ graphql }) => json(graphql))),
        route("POST", "/__fake/rate-limit", ({ request }) =>
          readParams(request).pipe(
            Effect.flatMap((params) => update(() => ({ rateLimited: Number(params["requests"] ?? 1) }))),
            Effect.as(json({ ok: true })),
          ),
        ),
        route("POST", "/__fake/reset", () => Ref.set(state, initial(options)).pipe(Effect.as(json({ ok: true })))),
      ],
      ({ request, url }) =>
        Effect.succeed(json({ errors: [{ message: `fake linear: no route for ${request.method} ${url.pathname}` }] }, 404)),
    );
    return { app, state };
  });

const ofSession = <A extends { readonly sessionId: string }>(all: ReadonlyArray<A>, sessionId: string | null) =>
  sessionId ? all.filter((item) => item.sessionId === sessionId) : all;

export class LinearFake extends Context.Service<LinearFake, Fake<FakeLinearState>>()("@sortie/fakes/LinearFake") {}

export const layerLinearFake = (options: FakeLinearOptions = {}): Layer.Layer<LinearFake> =>
  Layer.effect(LinearFake, makeFakeLinear(options));

export const startFakeLinear = (options: FakeLinearOptions & ListenOptions = {}): FakeLinear =>
  startFake(makeFakeLinear(options), options, DEFAULT_LINEAR_PORT).server;
