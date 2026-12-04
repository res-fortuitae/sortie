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
import { bearer, json, randomId, readParams, redirect, serve, type FakeServer, type ListenOptions } from "./http.ts";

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
  activities: RecordedActivity[];
  sessionUpdates: RecordedSessionUpdate[];
  graphql: RecordedGraphql[];
  /** access token → refresh token issued with it. */
  tokens: Map<string, string>;
  /** Calls still to be answered with 429. */
  rateLimited: number;
  /** issue id → label names served by `issue(id) { labels { nodes { name } } }` (unknown issues: none). */
  issueLabels: Map<string, ReadonlyArray<string>>;
  organization: { readonly id: string; readonly name: string; readonly urlKey: string };
  viewer: { readonly id: string; readonly name: string; readonly email: string };
}

export interface FakeLinearOptions extends ListenOptions {
  readonly organizationId?: string;
  readonly organizationName?: string;
  /** Reject GraphQL calls without an Authorization header (default true). */
  readonly requireAuth?: boolean;
}

export type FakeLinear = FakeServer<FakeLinearState>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Find a GraphQL argument either in `variables.<name>` or inline in the query. */
const firstRecord = (...values: ReadonlyArray<unknown>): Record<string, unknown> | undefined =>
  values.find(isRecord) as Record<string, unknown> | undefined;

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
const activityProblem = (input: Record<string, unknown>): string | undefined => {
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
const sessionUpdateProblem = (input: Record<string, unknown>): string | undefined => {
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

export const startFakeLinear = (options: FakeLinearOptions = {}): FakeLinear => {
  const state: FakeLinearState = {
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
  };
  const requireAuth = options.requireAuth ?? true;
  const now = () => new Date().toISOString();

  const graphql = async (request: Request): Promise<Response> => {
    const token = bearer(request);
    let payload: { query?: unknown; variables?: unknown };
    try {
      payload = (await request.json()) as typeof payload;
    } catch {
      return json({ errors: [{ message: "Body is not valid JSON" }] }, 400);
    }
    const query = typeof payload.query === "string" ? payload.query : "";
    const variables = isRecord(payload.variables) ? payload.variables : {};
    state.graphql.push({ query, variables, at: now(), ...(token ? { token } : {}) });
    if (requireAuth && !token) {
      return json(
        { errors: [{ message: "Authentication required, not authenticated", extensions: { code: "AUTHENTICATION_ERROR" } }] },
        401,
      );
    }

    if (state.rateLimited > 0) {
      state.rateLimited--;
      return json({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED", type: "ratelimited" } }] }, 429, {
        "retry-after": "1",
        "x-ratelimit-requests-limit": "5000",
        "x-ratelimit-requests-remaining": "0",
        "x-ratelimit-requests-reset": String(Date.now() + 1000),
      });
    }

    if (query.includes("agentActivityCreate")) {
      const input = firstRecord(variables["input"], variables) ?? {};
      const rejected = activityProblem(input);
      if (rejected) return invalidInput(rejected);
      if (state.activities.some((a) => a.id === input["id"])) return invalidInput("Entity already exists");
      const sessionId = typeof input["agentSessionId"] === "string" ? input["agentSessionId"] : "";
      if (!sessionId) return json({ errors: [{ message: "agentSessionId is required" }] });
      const activity: RecordedActivity = {
        id: typeof input["id"] === "string" ? input["id"] : randomId("activity_"),
        sessionId,
        content: input["content"],
        ephemeral: input["ephemeral"] === true,
        createdAt: now(),
        ...(typeof input["signal"] === "string" ? { signal: input["signal"] } : {}),
        ...(input["signalMetadata"] !== undefined ? { signalMetadata: input["signalMetadata"] } : {}),
        ...(token ? { token } : {}),
      };
      state.activities.push(activity);
      console.log(`[fake-linear] activity ${sessionId}: ${JSON.stringify(activity.content).slice(0, 200)}`);
      return json({ data: { agentActivityCreate: { success: true, agentActivity: { id: activity.id } } } });
    }

    if (query.includes("agentSessionUpdate")) {
      const id = typeof variables["id"] === "string" ? variables["id"] : "";
      const input = firstRecord(variables["input"]) ?? {};
      const rejected = sessionUpdateProblem(input);
      if (rejected) return invalidInput(rejected);
      state.sessionUpdates.push({ sessionId: id, input, createdAt: now() });
      return json({ data: { agentSessionUpdate: { success: true, agentSession: { id } } } });
    }

    if (/\bissue\s*\(/.test(query)) {
      const id = typeof variables["id"] === "string" ? variables["id"] : "";
      const names = state.issueLabels.get(id) ?? [];
      return json({ data: { issue: { id, labels: { nodes: names.map((name) => ({ name })) } } } });
    }

    if (/\b(viewer|organization)\b/.test(query)) {
      const data: Record<string, unknown> = {};
      if (/\bviewer\b/.test(query)) data["viewer"] = state.viewer;
      if (/\borganization\b/.test(query)) data["organization"] = state.organization;
      return json({ data });
    }

    // Anything else: succeed generically so new calls don't hard-fail locally.
    const field = firstField(query) ?? "unknown";
    console.warn(`[fake-linear] unhandled GraphQL operation "${field}"`);
    return json({ data: { [field]: { success: true } } });
  };

  const oauthToken = async (request: Request): Promise<Response> => {
    const params = await readParams(request);
    const grant = params["grant_type"];
    if (grant === "authorization_code") {
      if (!params["code"]) return json({ error: "invalid_grant", error_description: "missing code" }, 400);
    } else if (grant === "refresh_token") {
      if (!params["refresh_token"]) {
        return json({ error: "invalid_grant", error_description: "missing refresh_token" }, 400);
      }
    } else {
      return json({ error: "unsupported_grant_type" }, 400);
    }
    const accessToken = randomId("lin_oauth_fake_");
    const refreshToken = randomId("lin_refresh_fake_");
    state.tokens.set(accessToken, refreshToken);
    return json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 86400,
      refresh_token: refreshToken,
      // Requested comma-separated (`scope=read,write`), returned space-separated
      // (`"scope": "read write"`): https://linear.app/developers/oauth-2-0-authentication
      scope: (params["scope"] ?? "read,write,app:assignable,app:mentionable").split(/[\s,]+/).filter(Boolean).join(" "),
    });
  };

  return serve(options, DEFAULT_LINEAR_PORT, state, async (request) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    switch (route) {
      case "POST /graphql":
        return graphql(request);
      case "GET /oauth/authorize": {
        const redirectUri = url.searchParams.get("redirect_uri");
        if (!redirectUri) return json({ error: "missing redirect_uri" }, 400);
        const target = new URL(redirectUri);
        target.searchParams.set("code", "fake-code");
        const st = url.searchParams.get("state");
        if (st !== null) target.searchParams.set("state", st);
        return redirect(target.toString());
      }
      case "POST /oauth/token":
        return oauthToken(request);
      case "GET /__fake/activities": {
        const sessionId = url.searchParams.get("sessionId");
        return json(sessionId ? state.activities.filter((a) => a.sessionId === sessionId) : state.activities);
      }
      case "GET /__fake/session-updates": {
        const sessionId = url.searchParams.get("sessionId");
        return json(sessionId ? state.sessionUpdates.filter((a) => a.sessionId === sessionId) : state.sessionUpdates);
      }
      case "GET /__fake/graphql":
        return json(state.graphql);
      case "POST /__fake/rate-limit":
        state.rateLimited = Number((await readParams(request))["requests"] ?? 1);
        return json({ ok: true });
      case "POST /__fake/reset":
        state.rateLimited = 0;
        state.activities = [];
        state.sessionUpdates = [];
        state.graphql = [];
        state.tokens.clear();
        state.issueLabels.clear();
        return json({ ok: true });
      default:
        return json({ errors: [{ message: `fake linear: no route for ${route}` }] }, 404);
    }
  });
};
