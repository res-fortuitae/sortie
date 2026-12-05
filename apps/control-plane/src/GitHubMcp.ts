/** A stateless MCP server. GitHub tokens never leave the Worker; every call rechecks the live session. */
import { isMcpToolAllowed, McpServerRegistry, McpServerName, SessionKey, type McpServerSpec } from "@sortie/core";
import { GitHubApp } from "@sortie/github";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Sessions, type ProxyGrant } from "./Rpc.ts";
import { readText } from "./Upstream.ts";

const number = { type: "integer", minimum: 1 };
const text = { type: "string", minLength: 1, maxLength: 65536 };
const state = { type: "string", enum: ["open", "closed", "all"] };
const page = { type: "integer", minimum: 1, maximum: 10000 };
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = [], write = false) => ({
  name, description, inputSchema: { type: "object", properties, required, additionalProperties: false },
  annotations: { readOnlyHint: !write, destructiveHint: write, openWorldHint: true },
});
export const githubTools = [
  tool("list_pull_requests", "List PRs in the session repository (100 per page).", { state, page }),
  tool("get_pull_request", "Read a PR, including its head and base branches.", { number }, ["number"]),
  tool("list_pull_request_files", "Read a PR's changed files and patches (100 per page).", { number, page }, ["number"]),
  tool("list_issues", "List repository issues (GitHub also includes PRs; 100 per page).", { state, page }),
  tool("get_issue", "Read an issue in the session repository.", { number }, ["number"]),
  tool("list_comments", "Read comments on an issue or PR (100 per page).", { number, page }, ["number"]),
  tool("create_pull_request", "Open a draft PR from the session branch. The runner pushes after each turn; reuse an existing PR when present.", { title: text, body: text, base: text }, ["title", "base"], true),
  tool("update_pull_request", "Update a PR's title or description. Does not merge or change branches.", { number, title: text, body: text }, ["number"], true),
  tool("create_issue", "Create an issue in the session repository.", { title: text, body: text }, ["title"], true),
  tool("update_issue", "Update an issue's title, description, or open/closed state.", { number, title: text, body: text, state: { type: "string", enum: ["open", "closed"] } }, ["number"], true),
  tool("create_comment", "Comment on an issue or PR in the session repository.", { number, body: text }, ["number", "body"], true),
];

type Args = Record<string, string | number>;
const allowed = (grant: ProxyGrant, spec: McpServerSpec, name: string) => Object.hasOwn(grant.mcp, "github") &&
  isMcpToolAllowed(spec, grant.mcp[McpServerName.make("github")]?.allow, name);
const validArgs = (spec: typeof githubTools[number], args: unknown): args is Args => {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
  const values = args as Record<string, unknown>;
  if (spec.inputSchema.required.some((key) => !Object.hasOwn(values, key))) return false;
  return Object.entries(values).every(([key, value]) => {
    const property = spec.inputSchema.properties[key] as { type: string; minimum?: number; maximum?: number; maxLength?: number; enum?: string[] } | undefined;
    return Object.hasOwn(spec.inputSchema.properties, key) && property !== undefined && (property.type === "integer"
      ? typeof value === "number" && Number.isSafeInteger(value) && value >= (property.minimum ?? 1) && value <= (property.maximum ?? Number.MAX_SAFE_INTEGER)
      : typeof value === "string" && value.length > 0 && value.length <= (property.maxLength ?? 65536) && (!property.enum || property.enum.includes(value)));
  });
};

/** Paths are chosen here, never supplied by the caller. Repository and PR head come from the grant. */
export const githubOperation = (name: string, args: Args, branch: string) => {
  const n = args.number;
  const query = `per_page=100&page=${args.page ?? 1}`;
  const content = Object.fromEntries(Object.entries(args).filter(([key]) => key !== "number"));
  switch (name) {
    case "list_pull_requests": return { method: "GET", path: `/pulls?state=${args.state ?? "open"}&${query}` } as const;
    case "get_pull_request": return { method: "GET", path: `/pulls/${n}` } as const;
    case "list_pull_request_files": return { method: "GET", path: `/pulls/${n}/files?${query}` } as const;
    case "list_issues": return { method: "GET", path: `/issues?state=${args.state ?? "open"}&${query}` } as const;
    case "get_issue": return { method: "GET", path: `/issues/${n}` } as const;
    case "list_comments": return { method: "GET", path: `/issues/${n}/comments?${query}` } as const;
    case "create_pull_request": return { method: "POST", path: "/pulls", body: { ...content, head: branch, draft: true } } as const;
    case "update_pull_request": return { method: "PATCH", path: `/pulls/${n}`, body: content } as const;
    case "create_issue": return { method: "POST", path: "/issues", body: content } as const;
    case "update_issue": return { method: "PATCH", path: `/issues/${n}`, body: content } as const;
    case "create_comment": return { method: "POST", path: `/issues/${n}/comments`, body: content } as const;
    default: return undefined;
  }
};

export const isGitHubMcpPath = (path: string) => /^\/mcp\/[A-Za-z0-9_-]+\/github$/.test(path);
const response = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });
const rpcError = (id: unknown, code: number, message: string) => response({ jsonrpc: "2.0", id, error: { code, message } });

export const handleGitHubMcp = (request: HttpServerRequest) => Effect.gen(function* () {
  const key = new URL(request.url, "https://sortie.invalid").pathname.split("/")[2]!;
  const sessions = yield* Sessions;
  const session = sessions.get(SessionKey.make(key));
  const bearer = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
  if (!bearer) return response({ error: "authentication required" }, 401);
  const grant = yield* session.authorize(bearer);
  if (!grant) return response({ error: "session unavailable" }, 401);
  if (!Object.hasOwn(grant.mcp, "github")) return response({ error: "server not granted" }, 403);
  const server = yield* (yield* McpServerRegistry).get("github");
  if (request.method === "GET") return HttpServerResponse.empty({ status: 405 });
  if (request.method === "DELETE") return HttpServerResponse.empty({ status: 204 });
  if (request.method !== "POST") return HttpServerResponse.empty({ status: 405 });
  if (!(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return response({ error: "expected application/json" }, 415);
  const raw = yield* readText(request, 256 * 1024);
  let message: { id?: string | number | null; method?: string; params?: { name?: string; arguments?: unknown } };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object" || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") return rpcError(null, -32600, "invalid request");
    message = parsed;
  } catch { return rpcError(null, -32700, "invalid JSON"); }
  const id = message.id ?? null;
  const ok = (result: unknown) => response({ jsonrpc: "2.0", id, result });
  if (!Object.hasOwn(message, "id")) return HttpServerResponse.empty({ status: 202 });
  switch (message.method) {
    case "initialize": return ok({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "sortie-github", version: "1.0.0" } });
    case "ping": return ok({});
    case "tools/list": return ok({ tools: githubTools.filter((tool) => allowed(grant, server, tool.name)) });
    case "tools/call": break;
    default: return rpcError(id, -32601, "method not found");
  }
  const name = message.params?.name ?? "";
  const spec = githubTools.find((tool) => tool.name === name);
  const permitted = spec !== undefined && allowed(grant, server, name);
  yield* session.audit([{ server: McpServerName.make("github"), tool: name.slice(0, 200), decision: permitted ? "allowed" : "denied" }]);
  if (!permitted) return rpcError(id, -32602, "tool not granted");
  const args = message.params?.arguments ?? {};
  if (!validArgs(spec, args)) return rpcError(id, -32602, "invalid tool arguments");
  const operation = githubOperation(name, args, grant.branch)!;
  const app = yield* GitHubApp;
  const permissions = { [operation.path.startsWith("/pulls") ? "pull_requests" : "issues"]: operation.method === "GET" ? "read" : "write" } as const;
  const result = yield* Effect.gen(function* () {
    const { token } = yield* app.token({ _tag: "Named", ...grant.repo, permissions });
    const url = `${app.settings.apiUrl.replace(/\/$/, "")}/repos/${encodeURIComponent(grant.repo.owner)}/${encodeURIComponent(grant.repo.name)}${operation.path}`;
    let outgoing = HttpClientRequest.make(operation.method)(url).pipe(HttpClientRequest.bearerToken(token), HttpClientRequest.setHeader("Accept", "application/vnd.github+json"));
    if ("body" in operation) outgoing = outgoing.pipe(HttpClientRequest.bodyJsonUnsafe(operation.body));
    return yield* app.transport.send(name, outgoing).pipe(
      Effect.tapError((error) => error.kind === "unauthorized" ? app.rejected(token) : Effect.void),
    );
  }).pipe(
    Effect.map((text) => ({ content: [{ type: "text", text }] })),
    // Upstream errors may quote a submitted body; expose only classification, never tokens or arguments.
    Effect.catch((error) => Effect.succeed({ isError: true, content: [{ type: "text", text: `GitHub ${error.status ?? error.kind}: request failed. Check the App installation and repository permissions.` }] })),
  );
  return ok(result);
}).pipe(
  Effect.catch(() => Effect.succeed(response({ error: "GitHub tools unavailable" }, 502))),
);
