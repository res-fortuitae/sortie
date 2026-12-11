/**
 * Contract tests against Linear's published GraphQL schema
 * (`fixtures/linear-schema.graphql`, vendored from linear/linear
 * `packages/sdk/src/schema.graphql`).
 *
 * - Every GraphQL document we send validates against the schema.
 * - The variables our code paths actually send coerce to the declared input
 *   types, and `JSONObject` payloads (`content`, `signalMetadata`) match the
 *   types / rules the schema documents for them.
 * - Schema-shaped responses (produced by executing our documents against the
 *   schema) decode in our code.
 * - Every webhook field our decoder reads exists on Linear's webhook payload
 *   types with compatible nullability and type.
 * - The fake webhook builder in `apps/fakes` emits only (and all required)
 *   schema fields, and its payloads decode.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Crypto, TenantTokens } from "@sortie/core";
import type { InboundEvent, Integration, Reporter, SessionEventBody } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as AST from "effect/SchemaAST";
import {
  buildSchema,
  getNamedType,
  getNullableType,
  getVariableValues,
  graphql,
  isEnumType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  Kind,
  parse,
  validate,
} from "graphql";
import type { GraphQLField, GraphQLObjectType, GraphQLOutputType, OperationDefinitionNode } from "graphql";
import { AgentSessionEvent, decodeWebhook, GRAPHQL_DOCUMENTS, LinearIntegration, layerLinear, type LinearSettings, makeLinearInstall } from "../src/index.ts";
import { eventOf, handoff } from "./Events.ts";
import { allowing } from "./Owner.ts";
import { fakeHttp, json } from "./FakeHttp.ts";
import type { Captured, Handler } from "./FakeHttp.ts";

const schema = buildSchema(readFileSync(new URL("./fixtures/linear-schema.graphql", import.meta.url), "utf8"));

const objectType = (name: string): GraphQLObjectType => {
  const type = schema.getType(name);
  if (!isObjectType(type)) throw new Error(`schema has no object type ${name}`);
  return type;
};

const operationOf = (source: string): OperationDefinitionNode => {
  const op = parse(source).definitions.find((d) => d.kind === Kind.OPERATION_DEFINITION);
  if (!op || op.kind !== Kind.OPERATION_DEFINITION) throw new Error("no operation");
  return op;
};

// ---------------------------------------------------------------------------
// Documents

describe("GraphQL documents", () => {
  for (const [name, source] of Object.entries(GRAPHQL_DOCUMENTS)) {
    test(`${name} validates against Linear's schema`, () => {
      expect(validate(schema, parse(source)).map((e) => e.message)).toEqual([]);
    });
  }
});

// ---------------------------------------------------------------------------
// Variables and responses, as produced by the real code paths

const settings: LinearSettings = {
  clientId: "client-1",
  clientSecret: Redacted.make("client-secret"),
  webhookSecret: Redacted.make("whsec_contract"),
  apiUrl: "http://linear.test",
  authorizeUrl: "http://linear.test/oauth/authorize",
};

const owner = allowing("user-1");

const tokensLayer = Layer.succeed(TenantTokens)({
  accessToken: (source, tenantId) => Effect.succeed(`tok-${source}-${tenantId}`),
});

/** Resolvers producing data of the schema's declared shapes (execution prunes to our selections). */
const rootValue = {
  agentActivityCreate: () => ({ success: true, lastSyncId: 1, agentActivity: { id: "act-1" } }),
  agentSessionUpdate: () => ({ success: true, lastSyncId: 1, agentSession: { id: "sess-1" } }),
  viewer: () => ({ id: "app-user-1" }),
  organization: () => ({ id: "org-1", name: "Acme" }),
  issue: () => ({
    id: "issue-1",
    description: "agent:milo please",
    creator: { id: "user-1" },
    labels: { nodes: [{ name: "env:web" }, { name: "bug" }] },
    project: { labels: { nodes: [{ name: "repo:acme/web" }] } },
  }),
};

interface Sent {
  readonly query: string;
  readonly variables: Record<string, unknown>;
}

/** Executes every GraphQL request against the schema; `errors` (incl. variable coercion) fail the call. */
const schemaBackedLinear = () => {
  const sent: Array<Sent> = [];
  const handler: Handler = async (req: Captured) => {
    if (req.url.endsWith("/oauth/token")) {
      return json({ access_token: "lin_oauth_1", refresh_token: "lin_refresh_1", expires_in: 3600, scope: "read" });
    }
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    sent.push(body);
    const result = await graphql({ schema, source: body.query, variableValues: body.variables, rootValue });
    return json(result);
  };
  const http = fakeHttp(handler);
  const run = <A, E>(f: (linear: Integration) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* f(yield* LinearIntegration);
      }).pipe(Effect.provide(layerLinear(settings).pipe(Layer.provide(Layer.mergeAll(http.layer, tokensLayer, owner))))),
    );
  const install = makeLinearInstall(settings).pipe(Effect.provide(http.layer));
  return { sent, run, install };
};

const signedRequest = async (payload: unknown) => {
  const body = JSON.stringify(payload);
  return {
    method: "POST",
    url: new URL("http://worker.test/hooks/linear"),
    headers: new Headers({
      "content-type": "application/json",
      "linear-signature": await Effect.runPromise(Crypto.hmacSha256Hex(Redacted.value(settings.webhookSecret), body)),
    }),
    body,
  };
};

const minimalCreated = () => ({
  type: "AgentSessionEvent",
  action: "created",
  organizationId: "org-1",
  appUserId: "app-user-1",
  oauthClientId: "oc-1",
  webhookId: "wh-1",
  webhookTimestamp: Date.now(),
  createdAt: new Date().toISOString(),
  agentSession: { id: "sess-1", issueId: "issue-1", creator: { id: "user-1" } },
});

/** Drive every code path that talks GraphQL; return what was sent. */
const exerciseAll = async () => {
  const linear = schemaBackedLinear();
  const context = { source: "linear", tenantId: "org-1", externalSessionId: "sess-1", meta: {} };
  const drive = (f: (r: Reporter) => Effect.Effect<void, unknown>) =>
    linear.run((l) => f(l.reporter(context)));
  await linear.run((l) =>
    l.acknowledge({
      ...context,
      _tag: "SessionStarted",
      requester: { id: "user-1" },
      task: { title: "t", body: "b" },
      hints: {},
    }),
  );
  await drive((r) => r.thought("thinking", { ephemeral: true }));
  await drive((r) => r.thought("durable"));
  await drive((r) => r.action("Read", "src/index.ts", "42 lines"));
  await drive((r) => r.action("Search", "TODO"));
  await drive((r) => r.response("done"));
  await drive((r) => r.error("boom"));
  await drive((r) =>
    r.requestAuth({
      body: "Connect Anthropic",
      url: "https://worker.test/settings?t=abc",
      providerName: "Anthropic",
      userId: "user-1",
    }),
  );
  await drive((r) => r.addLink({ label: "Pull request", url: "https://github.com/acme/api/pull/1" }));
  const pullRequest = { number: 1, url: "https://github.com/acme/api/pull/1" };
  const bodies: ReadonlyArray<SessionEventBody> = [
    { _tag: "Thought", text: "hm", ephemeral: true },
    { _tag: "Action", tool: "Bash", parameter: "ls" },
    { _tag: "Action", tool: "Bash", parameter: "ls", result: "a" },
    { _tag: "Message", text: "more follows" },
    { _tag: "Warning", text: "careful" },
    { _tag: "RateLimited", text: "wait", resetsAt: null },
    { _tag: "Link", label: "PR", url: pullRequest.url },
    { _tag: "AuthRequired", url: "https://worker.test/s", providerName: "GitHub", text: "Connect" },
    { _tag: "TurnCompleted", text: "done", isError: false, handoff: handoff({ pullRequest }) },
    { _tag: "Completed", handoff: handoff({ pullRequest }) },
    { _tag: "Failed", handoff: handoff({ outcome: "failed", pushed: false }) },
    { _tag: "Stopped", handoff: handoff({ outcome: "stopped" }) },
  ];
  for (const [i, body] of bodies.entries()) await linear.run((l) => l.deliver!(eventOf(i + 1, body), context));
  const installed = await Effect.runPromise(
    Effect.flatMap(linear.install, (flow) =>
      flow.complete({ redirectUri: "https://worker.test/oauth/linear/callback", code: "c" }),
    ),
  );
  const decoded = await linear.run((l) =>
    Effect.promise(() => signedRequest(minimalCreated())).pipe(Effect.flatMap(l.decode)),
  );
  // Labels are fetched by `enrich` (queue consumer), not during decode.
  const events = await linear.run((l) =>
    Effect.forEach(decoded, (e) => (e._tag === "SessionStarted" && l.enrich ? l.enrich(e) : Effect.succeed(e))),
  );
  return { sent: linear.sent, installed, events };
};

describe("variables and responses", () => {
  test("every request validates, its variables coerce, and schema-shaped responses decode", async () => {
    const { sent, installed, events } = await exerciseAll();

    for (const { query, variables } of sent) {
      expect(validate(schema, parse(query)).map((e) => e.message)).toEqual([]);
      const coerced = getVariableValues(schema, operationOf(query).variableDefinitions ?? [], variables);
      expect("errors" in coerced ? coerced.errors?.map((e) => e.message) : []).toEqual([]);
    }

    // Every document we export was actually exercised.
    expect(new Set(sent.map((s) => s.query))).toEqual(new Set(Object.values(GRAPHQL_DOCUMENTS)));

    // Responses shaped by the schema decode in our code.
    expect(installed).toMatchObject({ tenantId: "org-1", tenantName: "Acme" });
    expect(events).toHaveLength(1);
    // The requester's own description and the project's `repo:` label reached the session through the schema-shaped answer.
    expect((events[0] as Extract<InboundEvent, { _tag: "SessionStarted" }>).hints).toEqual({ agent: "milo", repository: "acme/web" });
  });

  test("agentActivityCreate content and signal payloads match the schema's types and rules", async () => {
    const { sent } = await exerciseAll();
    const inputs = sent
      .filter((s) => s.query === GRAPHQL_DOCUMENTS.AGENT_ACTIVITY_CREATE)
      .map((s) => s.variables["input"] as Record<string, unknown>);
    expect(inputs.length).toBeGreaterThan(0);

    const activityTypes = (schema.getType("AgentActivityType") as { getValues(): ReadonlyArray<{ name: string }> })
      .getValues()
      .map((v) => v.name);
    const signalMetadataDoc = schema.getType("AgentActivityCreateInput")!.toConfig() as {
      fields: Record<string, { description?: string | null }>;
    };
    const metadataDescription = signalMetadataDoc.fields["signalMetadata"]?.description ?? "";

    for (const input of inputs) {
      const content = input["content"] as Record<string, unknown>;
      const type = content["type"];
      expect(activityTypes).toContain(type as string);
      // "Linear creates user prompt activities itself; this input accepts only agent output."
      expect(type).not.toBe("prompt");
      // `content` is a JSONObject; it must be shaped like the matching AgentActivity<Type>Content.
      const contentType = objectType(`AgentActivity${String(type).charAt(0).toUpperCase()}${String(type).slice(1)}Content`);
      expect(jsonShapeErrors(content, contentType, "content")).toEqual([]);
      // "only thought and action activities can be ephemeral."
      if (input["ephemeral"] !== undefined) expect(["thought", "action"]).toContain(type as string);
      // "Use auth or select only with an elicitation"; "stop is reserved for user prompts".
      if (input["signal"] === "auth" || input["signal"] === "select") expect(type).toBe("elicitation");
      if (input["signal"] === "continue") expect(type).toBe("response");
      expect(input["signal"]).not.toBe("stop");
      if (input["signal"] === "auth") {
        const metadata = input["signalMetadata"] as Record<string, unknown>;
        expect(typeof metadata["url"]).toBe("string");
        for (const key of Object.keys(metadata)) expect(metadataDescription).toContain(key);
      }
    }
  });
});

describe("agentSessionUpdate", () => {
  test("plans and links match the rules the schema documents", async () => {
    const inputs = (await exerciseAll()).sent
      .filter((s) => s.query === GRAPHQL_DOCUMENTS.AGENT_SESSION_UPDATE)
      .map((s) => s.variables["input"] as Record<string, unknown>);
    const plans = inputs.flatMap((input) => (input["plan"] === undefined ? [] : [input["plan"] as ReadonlyArray<object>]));
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(plan.length).toBeGreaterThanOrEqual(1);
      expect(plan.length).toBeLessThanOrEqual(100);
      // "Each entry must contain only content (1 to 10,000 characters) and status (…)."
      for (const entry of plan) {
        expect(Object.keys(entry).sort()).toEqual(["content", "status"]);
        expect(["pending", "inProgress", "completed", "canceled"]).toContain((entry as { status: string }).status);
      }
    }
    // "Cannot be combined with externalUrls."
    for (const input of inputs) expect(input).not.toHaveProperty("externalUrls");
  });
});

// ---------------------------------------------------------------------------
// Webhook decoder ↔ schema

/** `JSONObject` fields whose documented shape is a specific object type. */
const JSON_OBJECT_SHAPES: Record<string, string> = {
  "AgentActivityWebhookPayload.content": "AgentActivityPromptContent",
};

const fieldOf = (type: GraphQLObjectType, name: string): GraphQLField<unknown, unknown> | undefined =>
  type.getFields()[name];

/** Peel `NullOr` / `optionalKey` off an Effect Schema AST. */
const unwrap = (ast: AST.AST): { readonly ast: AST.AST; readonly nullable: boolean } => {
  if (ast._tag === "Union") {
    const rest = ast.types.filter((t) => t._tag !== "Null" && t._tag !== "Undefined");
    if (rest.length === 1 && rest.length < ast.types.length) return { ast: rest[0]!, nullable: true };
  }
  return { ast, nullable: false };
};

const scalarKind = (name: string): "string" | "number" | "boolean" | "object" | "unknown" => {
  switch (name) {
    case "String":
    case "ID":
    case "DateTime":
    case "TimelessDate":
      return "string";
    case "Float":
    case "Int":
      return "number";
    case "Boolean":
      return "boolean";
    case "JSONObject":
      return "object";
    default:
      return "unknown";
  }
};

/** Errors for every decoder field that is missing from, or incompatible with, the GraphQL type. */
const decoderErrors = (ast: AST.AST, gqlType: GraphQLOutputType, path: string): Array<string> => {
  const errors: Array<string> = [];
  const named = getNamedType(gqlType);
  const { ast: inner } = unwrap(ast);

  if (inner._tag === "Unknown" || inner._tag === "Any") return errors;
  if (isListType(getNullableType(gqlType))) {
    if (inner._tag !== "Arrays") errors.push(`${path}: schema is a list`);
    return errors;
  }
  if (inner._tag === "Objects") {
    let target: GraphQLObjectType | undefined;
    if (isObjectType(named)) target = named;
    else if (isScalarType(named) && named.name === "JSONObject") {
      const shape = JSON_OBJECT_SHAPES[path.split(".").slice(-2).join(".")];
      if (shape) target = objectType(shape);
      else return errors; // free-form JSON object
    }
    if (!target) return [`${path}: decoder expects an object, schema has ${named.name}`];
    for (const ps of inner.propertySignatures) {
      const name = String(ps.name);
      const field = fieldOf(target, name);
      const where = `${target.name}.${name}`;
      if (!field) {
        errors.push(`${where}: not in schema`);
        continue;
      }
      const decoderRequired = !AST.isOptional(ps.type) && !unwrap(ps.type).nullable;
      if (decoderRequired && !isNonNullType(field.type)) errors.push(`${where}: decoder requires it but schema is nullable`);
      errors.push(...decoderErrors(ps.type, field.type, where));
    }
    return errors;
  }
  const expected = isEnumType(named) ? "string" : isScalarType(named) ? scalarKind(named.name) : "object";
  const actual =
    inner._tag === "String"
      ? "string"
      : inner._tag === "Number"
        ? "number"
        : inner._tag === "Boolean"
          ? "boolean"
          : inner._tag === "Literal"
            ? typeof inner.literal
            : inner._tag;
  if (expected !== "unknown" && expected !== actual) errors.push(`${path}: decoder ${actual}, schema ${named.name}`);
  return errors;
};

/** Errors for every JSON value that is not in, or does not match, the GraphQL type (and missing non-null fields). */
const jsonShapeErrors = (value: unknown, type: GraphQLObjectType, path: string): Array<string> => {
  const errors: Array<string> = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [`${path}: expected object`];
  const record = value as Record<string, unknown>;
  for (const [name, field] of Object.entries(type.getFields())) {
    if (isNonNullType(field.type) && (record[name] === undefined || record[name] === null)) {
      errors.push(`${type.name}.${name}: required (${String(field.type)}) but missing`);
    }
  }
  for (const [name, v] of Object.entries(record)) {
    const field = fieldOf(type, name);
    const where = `${type.name}.${name}`;
    if (!field) {
      errors.push(`${where}: not in schema`);
      continue;
    }
    if (v === null || v === undefined) continue;
    const nullable = getNullableType(field.type);
    const named = getNamedType(field.type);
    if (isListType(nullable)) {
      if (!Array.isArray(v)) errors.push(`${where}: expected list`);
      else if (isObjectType(named)) v.forEach((item, i) => errors.push(...jsonShapeErrors(item, named, `${where}[${i}]`)));
      continue;
    }
    if (isObjectType(named)) {
      errors.push(...jsonShapeErrors(v, named, where));
      continue;
    }
    if (isEnumType(named)) {
      if (!named.getValues().some((e) => e.name === v)) errors.push(`${where}: ${JSON.stringify(v)} not in ${named.name}`);
      continue;
    }
    if (isScalarType(named)) {
      const shape = JSON_OBJECT_SHAPES[where];
      if (shape) {
        errors.push(...jsonShapeErrors(v, objectType(shape), where));
        continue;
      }
      const kind = scalarKind(named.name);
      if (kind !== "unknown" && typeof v !== kind) errors.push(`${where}: ${typeof v}, schema ${named.name}`);
    }
  }
  return errors;
};

describe("webhook payload", () => {
  const eventType = objectType("AgentSessionEventWebhookPayload");

  test("every field the decoder reads exists on AgentSessionEventWebhookPayload with a compatible type", () => {
    expect(decoderErrors(AgentSessionEvent.ast, eventType, "AgentSessionEventWebhookPayload")).toEqual([]);
  });

  test("the facts the decoder relies on", () => {
    const activity = objectType("AgentActivityWebhookPayload");
    const session = objectType("AgentSessionWebhookPayload");
    const issue = objectType("IssueWithDescriptionChildWebhookPayload");
    // Prompt text lives in `agentActivity.content.body` (content is a JSONObject holding AgentActivityPromptContent).
    expect(String(fieldOf(activity, "content")?.type)).toBe("JSONObject!");
    expect(fieldOf(activity, "body")).toBeUndefined();
    expect(String(fieldOf(objectType("AgentActivityPromptContent"), "body")?.type)).toBe("String!");
    // Stop is `agentActivity.signal == "stop"` (String on the webhook; AgentActivitySignal has `stop`).
    expect(String(fieldOf(activity, "signal")?.type)).toBe("String");
    const signals = (schema.getType("AgentActivitySignal") as { getValues(): ReadonlyArray<{ name: string }> })
      .getValues()
      .map((v) => v.name);
    expect(signals).toContain("stop");
    expect(signals).toContain("auth");
    // Creator is a UserChildWebhookPayload (name, email; no displayName) and may be absent.
    expect(String(fieldOf(session, "creator")?.type)).toBe("UserChildWebhookPayload");
    expect(fieldOf(objectType("UserChildWebhookPayload"), "displayName")).toBeUndefined();
    // Team key is there; labels are not (fetched via ISSUE_LABELS_QUERY instead).
    expect(String(fieldOf(issue, "team")?.type)).toBe("TeamChildWebhookPayload!");
    expect(String(fieldOf(objectType("TeamChildWebhookPayload"), "key")?.type)).toBe("String!");
    expect(fieldOf(issue, "labels")).toBeUndefined();
    // promptContext is a nullable String (present only on `created`); webhookTimestamp is ms as Float!.
    expect(String(fieldOf(eventType, "promptContext")?.type)).toBe("String");
    expect(String(fieldOf(eventType, "webhookTimestamp")?.type)).toBe("Float!");
  });
});

// ---------------------------------------------------------------------------
// apps/fakes webhook builder ↔ schema (loaded at runtime so it stays outside this package's tsc project)

interface FakesWebhook {
  readonly buildAgentSessionEvent: (options: {
    readonly action: "created" | "prompted" | "stop";
    readonly sessionId: string;
    readonly organizationId: string;
    readonly text?: string;
  }) => unknown;
}

const loadFakes = async (): Promise<FakesWebhook> => {
  const href = new URL("../../../apps/fakes/src/linear-webhook.ts", import.meta.url).href;
  return (await import(href)) as FakesWebhook;
};

describe("apps/fakes webhook builder", () => {
  for (const action of ["created", "prompted", "stop"] as const) {
    test(`${action}: emits only schema fields, all required fields, and decodes`, async () => {
      const { buildAgentSessionEvent } = await loadFakes();
      const payload = buildAgentSessionEvent({ action, sessionId: "sess-9", organizationId: "org-9", text: "hello" });
      expect(jsonShapeErrors(payload, objectType("AgentSessionEventWebhookPayload"), "payload")).toEqual([]);

      const events = await Effect.runPromise(
        decodeWebhook(Redacted.value(settings.webhookSecret), await signedRequest(payload)),
      );
      expect(events.map((e) => e._tag)).toEqual([
        action === "created" ? "SessionStarted" : action === "stop" ? "StopRequested" : "UserPrompted",
      ]);
      if (action === "prompted") expect(events[0]).toMatchObject({ body: "hello" });
    });
  }
});
