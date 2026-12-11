/** A stateless MCP server. GitHub tokens never leave the Worker; every call rechecks the live session. */
import { AgentRegistry, isMcpToolAllowed, McpServerRegistry, McpServerName, SessionKey, type McpServerSpec } from "@sortie/core";
import { GitHubApp } from "@sortie/github";
import { normalizeRepository, SessionSettings } from "@sortie/session";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { BranchLeaseStore } from "./BranchLeases.ts";
import { Sessions, type ProxyGrant } from "./Rpc.ts";
import { readText } from "./Upstream.ts";

const number = { type: "integer", minimum: 1 };
const text = { type: "string", minLength: 1, maxLength: 65536 };
const state = { type: "string", enum: ["open", "closed", "all"] };
const page = { type: "integer", minimum: 1, maximum: 10000 };
/** `owner/name`, neither part `.` or `..`. Reads only; which repositories is the agent's own `repositories`. */
const repository = { type: "string", maxLength: 200, pattern: "^(?!\\.{1,2}/)[\\w.-]+/(?!\\.{1,2}$)[\\w.-]+$" };
const filePath = { type: "string", minLength: 1, maxLength: 1024 };
const ref = { type: "string", minLength: 1, maxLength: 255, pattern: "^[A-Za-z0-9][\\w./@-]*$" };
const REPOSITORY_NOTE = " Optional `repository` (owner/name) reads another repository this agent is configured for; the default is the session repository.";
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = [], write = false) => ({
  name,
  description: write ? description : description + REPOSITORY_NOTE,
  // Writes never take a repository: they act on the session's.
  inputSchema: { type: "object", properties: write ? properties : { ...properties, repository }, required, additionalProperties: false },
  annotations: { readOnlyHint: !write, destructiveHint: write, openWorldHint: true },
});
export const githubTools = [
  tool("get_repository", "Read a repository's description, default branch, visibility and language.", {}),
  tool("list_repository_files", "List the files and directories at a path (the root by default) of a branch, tag or commit (the default branch by default). Environment files are never listed.", { path: filePath, ref }),
  tool("get_file_contents", "Read a text file (up to 100 kB, then truncated), or list a directory, at a branch, tag or commit (the default branch by default). Environment files are never readable.", { path: filePath, ref }, ["path"]),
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

/** A path inside a repository: no empty, `.` or `..` segment, no backslash or control character. */
const validPath = (value: string) => !/[\u0000-\u001f\u007f\\]/.test(value) && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
/** A branch, tag or commit: no `..`, `//`, trailing `/` or `.lock`. */
const validRef = (value: string) => !value.includes("..") && !value.includes("//") && !value.endsWith("/") && !value.endsWith(".lock");
const extraChecks: Record<string, (value: string) => boolean> = { path: validPath, ref: validRef };
/** Environment files hold secrets: no path through one is read, listed or patched. */
const isEnvName = (name: string) => /^\.env/i.test(name);
const isEnvPath = (value: string) => value.split("/").some(isEnvName);

type Args = Record<string, string | number>;
const allowed = (grant: ProxyGrant, spec: McpServerSpec, name: string) => Object.hasOwn(grant.mcp, "github") &&
  isMcpToolAllowed(spec, grant.mcp[McpServerName.make("github")]?.allow, name);
const validArgs = (spec: typeof githubTools[number], args: unknown): args is Args => {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
  const values = args as Record<string, unknown>;
  if (spec.inputSchema.required.some((key) => !Object.hasOwn(values, key))) return false;
  return Object.entries(values).every(([key, value]) => {
    const property = spec.inputSchema.properties[key] as { type: string; minimum?: number; maximum?: number; maxLength?: number; enum?: string[]; pattern?: string } | undefined;
    return Object.hasOwn(spec.inputSchema.properties, key) && property !== undefined && (property.type === "integer"
      ? typeof value === "number" && Number.isSafeInteger(value) && value >= (property.minimum ?? 1) && value <= (property.maximum ?? Number.MAX_SAFE_INTEGER)
      : typeof value === "string" && value.length > 0 && value.length <= (property.maxLength ?? 65536) && (!property.enum || property.enum.includes(value))
        && (property.pattern === undefined || new RegExp(property.pattern).test(value)) && (extraChecks[key]?.(value) ?? true));
  });
};

const encodePath = (value: string) => value.split("/").map(encodeURIComponent).join("/");
const refQuery = (value: string | number | undefined) => value === undefined ? "" : `?ref=${encodeURIComponent(String(value))}`;

/** Paths are chosen here, never supplied by the caller. PR head comes from the grant; the repository is resolved apart. */
export const githubOperation = (name: string, args: Args, branch: string) => {
  const n = args.number;
  const query = `per_page=100&page=${args.page ?? 1}`;
  const content = Object.fromEntries(Object.entries(args).filter(([key]) => key !== "number" && key !== "repository"));
  switch (name) {
    case "get_repository": return { method: "GET", path: "" } as const;
    case "get_file_contents": return { method: "GET", path: `/contents/${encodePath(String(args.path))}${refQuery(args.ref)}` } as const;
    case "list_repository_files": return { method: "GET", path: `${args.path === undefined ? "/contents" : `/contents/${encodePath(String(args.path))}`}${refQuery(args.ref)}` } as const;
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

const permissionsOf = (name: string, method: string) =>
  name === "get_repository" ? { metadata: "read" } as const
  : name === "get_file_contents" || name === "list_repository_files" ? { contents: "read" } as const
  : { [name.includes("pull_request") ? "pull_requests" : "issues"]: method === "GET" ? "read" : "write" } as const;

type Target = { readonly owner: string; readonly name: string } | { readonly refused: string };
/**
 * The repository a call acts on. The session's own is always allowed; another only if the agent's configured
 * `repositories` cover it, and, when it is the agent-source repository, only for an agent with `allowAgentSource`.
 * Nothing is minted for a refused one.
 */
const resolveTarget = (agent: string, session: { readonly owner: string; readonly name: string }, asked: string | undefined) =>
  Effect.gen(function* (): Effect.fn.Return<Target, never, AgentRegistry> {
    if (asked === undefined) return { owner: session.owner, name: session.name };
    const [owner = "", name = ""] = asked.split("/");
    if (`${owner}/${name}`.toLowerCase() === `${session.owner}/${session.name}`.toLowerCase()) return { owner: session.owner, name: session.name };
    const outside = { refused: `Repository "${asked}" is outside the repositories this agent may read.` };
    const bundle = yield* (yield* AgentRegistry).get(agent).pipe(Effect.option);
    if (Option.isNone(bundle)) return outside;
    const spec = bundle.value.spec;
    const lower = { owner: owner.toLowerCase(), name: name.toLowerCase() };
    const covered = spec.repositories.some((pattern) => {
      const [patternOwner = "", patternName = ""] = pattern.toLowerCase().split("/");
      return patternOwner === lower.owner && (patternName === "*" || patternName === lower.name);
    });
    if (!covered) return outside;
    if (spec.allowAgentSource !== true) {
      const settings = yield* Effect.serviceOption(SessionSettings);
      // Without the setting the agent-source repository cannot be told from any other.
      if (Option.isNone(settings)) return { refused: `Repository "${asked}" cannot be read: the agent-source repository is not configured here, and this agent lacks allowAgentSource.` };
      const source = Option.getOrUndefined(settings.value.agentSourceRepository);
      if (source !== undefined && normalizeRepository(source) === `${lower.owner}/${lower.name}`) {
        return { refused: `Agent "${spec.name}" requires allowAgentSource to read ${asked}.` };
      }
    }
    return { owner, name };
  });

const MAX_FILE_BYTES = 100_000;
const MAX_ENTRIES = 500;
const json = (value: unknown) => JSON.stringify(value);
const decodeBase64 = (value: string) => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
};
const entriesOf = (items: ReadonlyArray<unknown>) => {
  const entries = items.flatMap((item) => {
    const { name, path, type, size } = (item ?? {}) as Record<string, unknown>;
    return typeof name === "string" && typeof path === "string" && !isEnvPath(path)
      ? [{ name, path, type: typeof type === "string" ? type : "unknown", size: typeof size === "number" ? size : 0 }] : [];
  });
  return { entries: entries.slice(0, MAX_ENTRIES), truncated: entries.length > MAX_ENTRIES };
};
/** A file's text: UTF-8, the first 100 kB, never binary. Only whitelisted fields leave: no download or API links. */
const fileOf = (file: Record<string, unknown>) => {
  const { path, sha, size } = file;
  const head = { type: "file", path, sha, size };
  if (file.encoding !== "base64" || typeof file.content !== "string") {
    return { ...head, content: null, note: "File too large to read inline (over 1 MB); read a narrower file." };
  }
  const encoded = file.content.replace(/\s/g, "");
  const prefix = encoded.slice(0, Math.ceil(MAX_FILE_BYTES / 3) * 4);
  const bytes = decodeBase64(prefix);
  if (bytes.includes(0)) return { ...head, content: null, note: "File is binary; not shown." };
  const over = prefix.length < encoded.length || bytes.length > MAX_FILE_BYTES;
  const decoded = new TextDecoder().decode(bytes.subarray(0, MAX_FILE_BYTES));
  // A cut can split a character.
  return { ...head, truncated: over, content: over ? decoded.replace(/\uFFFD$/, "") : decoded };
};
/** What the agent receives. `undefined`: GitHub's answer was not in the shape asked for. */
const shape = (name: string, raw: string): string | undefined => {
  if (!["get_repository", "get_file_contents", "list_repository_files", "list_pull_request_files"].includes(name)) return raw;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  switch (name) {
    case "get_repository": {
      if (value === null || typeof value !== "object") return undefined;
      const pick = (key: string) => (value as Record<string, unknown>)[key];
      return json(Object.fromEntries(["full_name", "description", "private", "visibility", "default_branch", "language", "topics", "archived", "fork", "size", "pushed_at", "html_url"].map((key) => [key, pick(key)] as const).filter(([, field]) => field !== undefined)));
    }
    case "list_pull_request_files": {
      if (!Array.isArray(value)) return undefined;
      // A patch of an environment file is a read of it.
      return json(value.map((file: Record<string, unknown>) => [file?.filename, file?.previous_filename].some((path) => typeof path === "string" && isEnvPath(path))
        ? { ...file, patch: null, patch_withheld: "environment file" } : file));
    }
    default: {
      if (Array.isArray(value)) return json({ type: "dir", ...entriesOf(value) });
      if (value === null || typeof value !== "object") return undefined;
      const file = value as Record<string, unknown>;
      if (name === "list_repository_files") return json({ error: "path is a file; use get_file_contents" });
      if (file.type !== "file") return json({ type: file.type, path: file.path, note: "Not a regular file; not shown." });
      return typeof file.path === "string" && isEnvPath(file.path) ? undefined : json(fileOf(file));
    }
  }
};

/** Pull request writes are the branch's: they need its write lease. */
const PULL_REQUEST_WRITES = new Set(["create_pull_request", "update_pull_request"]);

/** Whether a pull request (GitHub's JSON) is from the session's own branch in the session repository. */
export const sameHead = (raw: string, grant: Pick<ProxyGrant, "repo" | "branch">): boolean => {
  try {
    const head = (JSON.parse(raw) as { head?: { ref?: unknown; repo?: { full_name?: unknown } | null } }).head;
    return head?.ref === grant.branch && typeof head.repo?.full_name === "string" &&
      head.repo.full_name.toLowerCase() === `${grant.repo.owner}/${grant.repo.name}`.toLowerCase();
  } catch {
    return false;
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
  if (spec.annotations.destructiveHint && typeof args === "object" && args !== null && Object.hasOwn(args, "repository")) {
    return rpcError(id, -32602, "repository override is not allowed for write tools");
  }
  if (!validArgs(spec, args)) return rpcError(id, -32602, "invalid tool arguments");
  if (typeof args.path === "string" && isEnvPath(args.path)) return rpcError(id, -32602, "path is not readable");
  const target = yield* resolveTarget(grant.agent, grant.repo, typeof args.repository === "string" ? args.repository : undefined);
  if ("refused" in target) return ok({ isError: true, content: [{ type: "text", text: target.refused }] });
  const operation = githubOperation(name, args, grant.branch)!;
  const writesPullRequest = PULL_REQUEST_WRITES.has(name);
  if (writesPullRequest) {
    // Only the current holder of the branch's write lease writes its pull request.
    const leaseRefusal = "This session does not hold the write lease of its branch; pull request writes are refused.";
    if (grant.leaseGeneration === null) return ok({ isError: true, content: [{ type: "text", text: leaseRefusal }] });
    const holds = yield* (yield* BranchLeaseStore)
      .holds({ repo: grant.repo, branch: grant.branch, holder: grant.sessionKey, generation: grant.leaseGeneration })
      .pipe(Effect.orElseSucceed(() => false));
    if (!holds) return ok({ isError: true, content: [{ type: "text", text: leaseRefusal }] });
  }
  const app = yield* GitHubApp;
  const permissions = permissionsOf(name, operation.method);
  const result = yield* Effect.gen(function* () {
    const { token } = yield* app.token({ _tag: "Named", owner: target.owner, name: target.name, permissions });
    const base = `${app.settings.apiUrl.replace(/\/$/, "")}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}`;
    if (name === "update_pull_request") {
      // Only the session branch's own pull request: never another session's or person's.
      const current = yield* app.transport.send("get_pull_request", HttpClientRequest.get(`${base}/pulls/${args.number}`).pipe(HttpClientRequest.bearerToken(token), HttpClientRequest.setHeader("Accept", "application/vnd.github+json")));
      if (!sameHead(current, grant)) return yield* Effect.fail({ status: 403, kind: "not_session_branch" } as const);
    }
    const url = `${base}${operation.path}`;
    let outgoing = HttpClientRequest.make(operation.method)(url).pipe(HttpClientRequest.bearerToken(token), HttpClientRequest.setHeader("Accept", "application/vnd.github+json"));
    if ("body" in operation) outgoing = outgoing.pipe(HttpClientRequest.bodyJsonUnsafe(operation.body));
    return yield* app.transport.send(name, outgoing).pipe(
      Effect.tapError((error) => error.kind === "unauthorized" ? app.rejected(token) : Effect.void),
    );
  }).pipe(
    Effect.map((raw) => {
      const shaped = shape(name, raw);
      return shaped === undefined
        ? { isError: true, content: [{ type: "text", text: "GitHub answered with something unexpected for this request." }] }
        : { content: [{ type: "text", text: shaped }] };
    }),
    // Upstream errors may quote a submitted body; expose only classification, never tokens or arguments.
    Effect.catch((error) => Effect.succeed({ isError: true, content: [{ type: "text", text: error.kind === "not_session_branch"
      ? "Only the pull request of this session's own branch can be updated."
      : `GitHub ${error.status ?? error.kind}: request failed. Check the App installation and repository permissions.` }] })),
  );
  return ok(result);
}).pipe(
  Effect.catch(() => Effect.succeed(response({ error: "GitHub tools unavailable" }, 502))),
);
