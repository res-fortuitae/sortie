import { IntegrationError, TenantTokens } from "@lca/core";
import type { InstallFlow, Integration, Reporter, ReporterContext, Settings } from "@lca/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { decodeData, fail, makeApi } from "./Api.ts";
import { decodeWebhook, SOURCE } from "./Webhook.ts";

export class LinearIntegration extends Context.Service<LinearIntegration, Integration>()("LinearIntegration") {}

export const ACKNOWLEDGE_TEXT = "Starting a sandbox for this task…";
export const ACKNOWLEDGE_TIMEOUT = "4 seconds";
export const OAUTH_SCOPES = "read,write,app:assignable,app:mentionable";

export const AGENT_ACTIVITY_CREATE = `mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
  agentActivityCreate(input: $input) { success }
}`;

export const AGENT_SESSION_UPDATE = `mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
  agentSessionUpdate(id: $id, input: $input) { success }
}`;

export const VIEWER_QUERY = `query { viewer { id } organization { id name } }`;

/** `agentActivityCreate` content payloads. */
export type ActivityContent =
  | { readonly type: "thought"; readonly body: string }
  | { readonly type: "action"; readonly action: string; readonly parameter: string; readonly result?: string }
  | { readonly type: "response"; readonly body: string }
  | { readonly type: "error"; readonly body: string }
  | { readonly type: "elicitation"; readonly body: string };

export interface ActivityInput {
  readonly agentSessionId: string;
  readonly content: ActivityContent;
  readonly ephemeral?: boolean;
  readonly signal?: string;
  readonly signalMetadata?: Record<string, string>;
}

const MutationResult = (field: string) =>
  Schema.Struct({
    [field]: Schema.NullOr(Schema.Struct({ success: Schema.Boolean })),
  });

const ViewerResult = Schema.Struct({
  viewer: Schema.Struct({ id: Schema.String }),
  organization: Schema.Struct({ id: Schema.String, name: Schema.String }),
});

export const layerLinear = (
  settings: Settings["linear"],
): Layer.Layer<LinearIntegration, never, HttpClient.HttpClient | TenantTokens> =>
  Layer.effect(
    LinearIntegration,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const tokens = yield* TenantTokens;
      const api = makeApi(client, settings.apiUrl);

      const mutate = (tenantId: string, field: string, query: string, variables: Record<string, unknown>) =>
        Effect.gen(function* () {
          const token = yield* tokens.accessToken(SOURCE, tenantId);
          const data = yield* api.graphql(token, query, variables);
          const result = yield* decodeData(field, MutationResult(field))(data);
          const payload = result[field];
          if (!payload?.success) return yield* fail(`${field}: success=false`);
        });

      const createActivity = (tenantId: string, input: ActivityInput) =>
        mutate(tenantId, "agentActivityCreate", AGENT_ACTIVITY_CREATE, { input });

      const reporter = (context: ReporterContext): Reporter => {
        const post = (content: ActivityContent, extra?: Omit<ActivityInput, "agentSessionId" | "content">) =>
          createActivity(context.tenantId, { agentSessionId: context.externalSessionId, content, ...extra });
        return {
          thought: (text, options) =>
            post({ type: "thought", body: text }, options?.ephemeral ? { ephemeral: true } : undefined),
          action: (action, parameter, result) =>
            post({ type: "action", action, parameter, ...(result !== undefined ? { result } : {}) }),
          response: (markdown) => post({ type: "response", body: markdown }),
          error: (markdown) => post({ type: "error", body: markdown }),
          requestAuth: (prompt) =>
            post(
              { type: "elicitation", body: prompt.body },
              {
                signal: "auth",
                signalMetadata: {
                  url: prompt.url,
                  providerName: prompt.providerName,
                  ...(prompt.userId !== undefined ? { userId: prompt.userId } : {}),
                },
              },
            ),
          addLink: (link) =>
            mutate(context.tenantId, "agentSessionUpdate", AGENT_SESSION_UPDATE, {
              id: context.externalSessionId,
              input: { addedExternalUrls: [{ label: link.label, url: link.url }] },
            }),
        };
      };

      const clientSecret = () => Redacted.value(settings.clientSecret);

      const install: InstallFlow = {
        authorizeUrl: ({ redirectUri, state }) => {
          const url = new URL(settings.authorizeUrl);
          url.searchParams.set("client_id", settings.clientId);
          url.searchParams.set("redirect_uri", redirectUri);
          url.searchParams.set("response_type", "code");
          url.searchParams.set("scope", OAUTH_SCOPES);
          url.searchParams.set("actor", "app");
          url.searchParams.set("state", state);
          url.searchParams.set("prompt", "consent");
          return url.toString();
        },
        complete: ({ redirectUri, code }) =>
          Effect.gen(function* () {
            const grant = yield* api.token({
              grant_type: "authorization_code",
              code,
              redirect_uri: redirectUri,
              client_id: settings.clientId,
              client_secret: clientSecret(),
            });
            const data = yield* api.graphql(grant.accessToken, VIEWER_QUERY);
            const { organization } = yield* decodeData("viewer", ViewerResult)(data);
            return { tenantId: organization.id, tenantName: organization.name, grant };
          }),
        refresh: (refreshToken) =>
          api
            .token({
              grant_type: "refresh_token",
              refresh_token: refreshToken,
              client_id: settings.clientId,
              client_secret: clientSecret(),
            })
            .pipe(
              // Keep the old refresh token if Linear does not rotate it.
              Effect.map((grant) => (grant.refreshToken ? grant : { ...grant, refreshToken })),
            ),
      };

      return LinearIntegration.of({
        id: SOURCE,
        decode: (request) => decodeWebhook(Redacted.value(settings.webhookSecret), request),
        acknowledge: (event) =>
          createActivity(event.tenantId, {
            agentSessionId: event.externalSessionId,
            content: { type: "thought", body: ACKNOWLEDGE_TEXT },
          }).pipe(
            Effect.timeout(ACKNOWLEDGE_TIMEOUT),
            Effect.catchTag("TimeoutError", () =>
              Effect.fail(new IntegrationError({ integration: SOURCE, message: "acknowledge timed out" })),
            ),
          ),
        reporter,
        install,
      });
    }),
  );
