import {
  CredentialVault,
  DurableStore,
  Ids,
  Integrations,
  InvalidWebhook,
  layerIds,
  layerMcpServers,
  makeIntegrations,
  McpServerName,
  TenantTokens,
} from "@sortie/core";
import { SessionId } from "@sortie/client";
import { SessionGateway } from "@sortie/integration-http";
import { McpAudit, McpSessionAuthorizer } from "@sortie/mcp-proxy";
import { answer, layerAgentRegistryTest, layerCredentialVaultMemory, layerIdempotencyMemory, makeAgentBundle, makeMemoryStore, webRequest } from "@sortie/testing";
import { SlackThreads } from "@sortie/integration-slack";
import { describe, expect, test } from "bun:test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { layerPublicOrigin } from "../src/Config.ts";
import { EventSpool, makeEventSpool } from "../src/EventSpool.ts";
import { layerSessionGateway } from "../src/HttpGateway.ts";
import { layerMcpAudit, layerMcpAuthorizer } from "../src/McpSessions.ts";
import { makePendingStarts, PendingStarts } from "../src/PendingStarts.ts";
import { MalformedCall, ObjectUnreachable, type SessionRpc } from "../src/Rpc.ts";
import { hooks, MAX_HOOK_BYTES } from "../src/routes/index.ts";
import { layerSlackThreads } from "../src/Threads.ts";
import { WebhookSink } from "../src/Webhooks.ts";
import { grant, layerSessionsGranting, layerSessionsOf } from "./Harness.ts";

const unreachable = new ObjectUnreachable({ object: "session", method: "x" });
const storeError = new DurableStore.StoreError({ operation: "get", key: "k", message: "m" });

describe("/hooks", () => {
  const hook = (body: BodyInit, headers: Record<string, string> = {}) =>
    Effect.gen(function* () {
      const read = yield* Ref.make(0);
      const integration = {
        id: "app",
        decode: ({ body }: { readonly body: string }) =>
          Ref.set(read, body.length).pipe(Effect.andThen(Effect.fail(new InvalidWebhook({ reason: "bad signature" })))),
        acknowledge: () => Effect.void,
        reporter: () => Effect.die("unused") as never,
      };
      const services = Layer.mergeAll(
        Layer.succeed(Integrations, makeIntegrations([integration])),
        layerIdempotencyMemory,
        layerPublicOrigin(Option.none()),
        Layer.succeed(WebhookSink, { send: () => Effect.void }),
        Layer.effect(PendingStarts, Effect.map(makeMemoryStore, makePendingStarts)),
        Layer.effect(EventSpool, Effect.gen(function* () {
          return makeEventSpool(yield* makeMemoryStore, yield* Ids);
        })).pipe(Layer.provide(layerIds.pipe(Layer.provide(SecureRandom.layerWebCrypto)))),
      );
      const request = webRequest("POST", "https://sortie.test/hooks/app", { body, headers, duplex: "half" } as RequestInit);
      const { status } = yield* answer(hooks).pipe(Effect.provideService(HttpServerRequest, request), Effect.provide(services));
      return [status, yield* Ref.get(read)];
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  test("are read up to a limit, before anyone knows who sent them", async () => {
    expect(await hook("x".repeat(MAX_HOOK_BYTES))).toEqual([401, MAX_HOOK_BYTES]);
    expect(await hook("x".repeat(MAX_HOOK_BYTES + 1))).toEqual([413, 0]);
    expect(await hook("x", { "content-length": "999999999" })).toEqual([413, 0]);
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        pulls++;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    expect(await hook(endless)).toEqual([413, 0]);
    expect(pulls).toBeLessThan(100);
  });

  test("one that breaks off is not an empty one", async () => {
    expect(await hook(new ReadableStream({ pull: (controller) => controller.error(new Error("cut")) }))).toEqual([400, 0]);
  });
});

describe("what depends on a session that fails", () => {
  const failures = [unreachable, storeError, new MalformedCall({ method: "x" })];

  test("the API says it is unavailable; a bug is no outage", async () => {
    const status = (rpc: Partial<SessionRpc>) =>
      Effect.flatMap(SessionGateway, (gateway) =>
        gateway.status({ sessionKey: grant.sessionKey, sessionId: SessionId.make("ses_1") }),
      ).pipe(
        Effect.provide(layerSessionGateway),
        Effect.provide(Layer.mergeAll(layerSessionsOf(() => rpc), layerPublicOrigin(Option.none()), layerAgentRegistryTest([makeAgentBundle()]))),
        Effect.runPromiseExit,
      );
    for (const error of failures) {
      const exit = await status({ status: () => Effect.fail(error) });
      expect(Option.getOrThrow(Exit.findErrorOption(exit))._tag).toBe("unavailable");
    }
    expect(Option.getOrThrow(Exit.findErrorOption(await status({ status: () => Effect.succeed(null) })))._tag).toBe("session_not_found");
    expect(Exit.hasDies(await status({ status: () => Effect.die(new TypeError("bug")) }))).toBe(true);
  });

  test("the MCP proxy refuses for now; a bug is no outage", async () => {
    const authorize = (rpc: Partial<SessionRpc>) =>
      Effect.flatMap(McpSessionAuthorizer, (service) => service.authorize(grant.sessionKey, Redacted.make("good"))).pipe(
        Effect.provide(layerMcpAuthorizer),
        Effect.provideService(TenantTokens, { accessToken: () => Effect.die("unexpected install lookup") }),
        Effect.provide(Layer.mergeAll(layerSessionsOf(() => rpc), layerCredentialVaultMemory(), layerMcpServers([]))),
        Effect.runPromiseExit,
      );
    for (const error of failures) {
      const exit = await authorize({ authorize: () => Effect.fail(error) });
      expect(Option.getOrThrow(Exit.findErrorOption(exit))._tag).toBe("McpAuthorizerUnavailable");
    }
    expect(Exit.hasDies(await authorize({ authorize: () => Effect.die(new TypeError("bug")) }))).toBe(true);
  });

  test("a tool call that could not be recorded is logged, not failed", () =>
    Effect.runPromise(
      Effect.flatMap(McpAudit, (audit) => audit.record(grant.sessionKey, [])).pipe(
        Effect.provide(layerMcpAudit),
        Effect.provide(layerSessionsOf(() => ({ audit: () => Effect.fail(unreachable) }))),
      ),
    ));

  test("Slack's lookup is tried again", async () => {
    const ref = { source: "slack", tenantId: "T", externalSessionId: "C:1" };
    const find = (rpc: Partial<SessionRpc>) =>
      Effect.flatMap(SlackThreads, (threads) => threads.find(ref)).pipe(
        Effect.provide(layerSlackThreads),
        Effect.provide(Layer.mergeAll(layerSessionsOf(() => rpc), Layer.effect(PendingStarts, Effect.map(makeMemoryStore, makePendingStarts)))),
        Effect.runPromiseExit,
      );
    const exit = await find({ status: () => Effect.fail(unreachable) });
    expect(Option.getOrThrow(Exit.findErrorOption(exit))).toMatchObject({ _tag: "IntegrationError", retryable: true });
    expect(await find({ status: () => Effect.succeed(null) })).toEqual(Exit.succeed(Option.none()));
  });
});

test("only the credentials of the agent's own per-session servers are handed on", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const board = McpServerName.make("board");
      const notes = McpServerName.make("notes");
      const vault = yield* CredentialVault;
      yield* vault.setSessionMcp(grant.sessionKey, board, { bearer: Redacted.make("b") });
      yield* vault.setSessionMcp(grant.sessionKey, notes, { bearer: Redacted.make("n") });
      const got = yield* Effect.flatMap(McpSessionAuthorizer, (service) =>
        service.authorize(grant.sessionKey, Redacted.make("good")),
      ).pipe(
        Effect.provide(layerMcpAuthorizer),
        Effect.provideService(TenantTokens, { accessToken: () => Effect.die("unexpected install lookup") }),
        Effect.provide(
          Layer.mergeAll(
            layerSessionsGranting({ mcp: { [board]: {} } }),
            layerMcpServers([board, notes].map((name) => ({ name, description: "d", auth: { _tag: "Session" }, denyTools: [] }) as const)),
          ),
        ),
      );
      expect(Object.keys(got.credentials)).toEqual(["board"]);
    }).pipe(Effect.provide(layerCredentialVaultMemory())),
  ));

test("install MCP credentials use only the configured tenant, refresh through TenantTokens, and are not taken from the VM", () =>
  Effect.runPromise(Effect.gen(function* () {
    const linear = McpServerName.make("linear");
    const lookups: string[] = [];
    const result = yield* Effect.flatMap(McpSessionAuthorizer, (service) => service.authorize(grant.sessionKey, Redacted.make("good"))).pipe(
      Effect.provide(layerMcpAuthorizer),
      Effect.provide(Layer.mergeAll(
        layerCredentialVaultMemory(),
        layerSessionsGranting({ source: "slack", tenantId: "unrelated-slack", mcp: { [linear]: {} } }),
        layerMcpServers([{ name: linear, description: "Linear", url: "https://mcp.linear.app/mcp", auth: { _tag: "Install", source: "linear", tenantId: "configured-workspace" }, denyTools: [] }]),
        Layer.succeed(TenantTokens, { accessToken: (source, tenantId) => Effect.sync(() => { lookups.push(`${source}/${tenantId}`); return "refreshed"; }) }),
      )),
    );
    expect(lookups).toEqual(["linear/configured-workspace"]);
    expect(Redacted.value(result.credentials[linear]!.bearer)).toBe("refreshed");
  })));
