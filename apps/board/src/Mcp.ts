/**
 * The per-dispatch Board MCP server, reached through Sortie's MCP proxy. Stateless streamable HTTP: one
 * JSON-RPC message per POST, plain JSON answers. The bearer names one dispatch; every call re-checks that the
 * dispatch is still its feature's current, running work, so an old attempt's bearer fails once superseded.
 */
import type { Board } from "@vercel/board";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type { Links } from "./Links.ts";
import { clip, sortieAgent } from "./Prompt.ts";
import type { Store } from "./Store.ts";
import { verifyBearer } from "./Tokens.ts";

export interface McpDeps {
  readonly secret: Redacted.Redacted<string>;
  readonly store: Store;
  readonly links: Links;
  readonly board: Board;
  readonly researchHugoAgent: string | null;
  readonly researchPlannerAgent: string;
  readonly now: () => number;
}

const MAX_BODY = 64 * 1024;

const tools = [
  { name: "task_get", description: "The feature's Board thread: its request and replies, oldest first.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  {
    name: "task_note",
    description: "Post a short progress note in the feature's Board thread.",
    inputSchema: { type: "object", properties: { text: { type: "string", maxLength: 4000 } }, required: ["text"], additionalProperties: false },
  },
] as const;

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** Which dispatch the bearer may still act for, or null. */
const authorize = (deps: McpDeps, header: string | null) => Effect.gen(function* () {
  const dispatchId = verifyBearer(deps.secret, header, deps.now());
  if (dispatchId === null) return null;
  const stored = yield* deps.store.getDispatch(dispatchId);
  if (stored === null) return null;
  const state = yield* deps.store.loadFeature(stored.featureId);
  const task = state?.tasks[dispatchId];
  if (state == null || task === undefined) return null;
  // Any unfinished feature: other steps may be held while this one still runs.
  const current = (state.status === "active" || state.status === "blocked") && state.generation === stored.request.generation && state.active.includes(dispatchId) && task.status === "running";
  if (!current) return null;
  const link = yield* deps.links.byFeature(stored.featureId);
  if (link === null) return null;
  const profile = sortieAgent(stored.request, deps) ?? stored.request.agent;
  return { taskId: link.taskId, profile };
});

export const handleMcp = (deps: McpDeps, request: Request) => Effect.gen(function* () {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const scope = yield* authorize(deps, request.headers.get("authorization")).pipe(Effect.orElseSucceed(() => undefined));
  if (scope === undefined) return new Response(null, { status: 503 });
  if (scope === null) return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY) return new Response(null, { status: 413 });
  const text = yield* Effect.promise(() => request.text());
  if (text.length > MAX_BODY) return new Response(null, { status: 413 });
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400); }
  const rpc = record(parsed);
  if (rpc === null || typeof rpc["method"] !== "string") return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }, 400);
  const id = rpc["id"];
  if (id === undefined) return new Response(null, { status: 202 }); // A notification.
  if (typeof id !== "string" && typeof id !== "number") return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid id" } }, 400);
  const answer = (result: unknown) => json({ jsonrpc: "2.0", id, result });
  const content = (value: string, isError = false) => answer({ content: [{ type: "text", text: value }], isError });
  const method = rpc["method"];
  const params = record(rpc["params"]) ?? {};

  if (method === "initialize") {
    const version = typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "2025-06-18";
    return answer({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "board", version: "1" } });
  }
  if (method === "ping") return answer({});
  if (method === "tools/list") return answer({ tools });
  if (method !== "tools/call") return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method" } });

  const agent = deps.board.as(scope.profile);
  switch (params["name"]) {
    case "task_get": {
      const thread = yield* Effect.tryPromise(() => agent.thread(scope.taskId, { limit: 100 })).pipe(Effect.option);
      if (thread._tag === "None") return content("The thread could not be read.", true);
      const messages = [thread.value.message, ...thread.value.replies].filter((message) => !message.deleted);
      return content(JSON.stringify(messages.map((message) => ({ id: message.id, by: message.author?.handle ?? message.by.actor, at: message.createdAt, text: clip(message.text, 4000) }))));
    }
    case "task_note": {
      const note = record(params["arguments"])?.["text"];
      if (typeof note !== "string" || note.trim() === "") return content("text is required", true);
      const posted = yield* Effect.tryPromise(() => agent.reply(scope.taskId, { text: clip(note, 4000), noSync: true })).pipe(Effect.option);
      return posted._tag === "Some" ? content("noted") : content("The note could not be posted.", true);
    }
    default:
      return content("unknown tool", true);
  }
});
