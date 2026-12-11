/**
 * What an agent may call, decided per tool call (the SDK's `PreToolUse` hook). Agents may use every tool, anywhere,
 * with two exceptions: the MCP servers and tools the agent's definition grants, and credentials. File tools run in the
 * CLI's own process, outside the Bash sandbox, so the credential paths the sandbox hides are checked here too, through
 * symlinks.
 */
import type { AgentBundle } from "@sortie/core";
import { realpathSync } from "node:fs";
import { posix } from "node:path";

export interface ToolCall {
  readonly tool: string;
  readonly input: unknown;
  /** Name of the subagent making the call. */
  readonly subagent?: string;
}

export type ToolDecision = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

export interface ToolScope {
  readonly bundle: AgentBundle;
  readonly cwd: string;
  /** MCP servers the session has endpoints for. */
  readonly mcpServers: ReadonlySet<string>;
  /** Credential paths no tool may read (or write). */
  readonly unreadable?: ReadonlyArray<string>;
  /** Paths no tool may write: credentials, and what runs with credentials outside the sandbox later. */
  readonly unwritable?: ReadonlyArray<string>;
  /** Resolves symlinks; the default reads the filesystem. */
  readonly realpath?: (path: string) => string;
}

const ALLOWED: ToolDecision = { allowed: true };
const deny = (reason: string): ToolDecision => ({ allowed: false, reason });

const WRITING: ReadonlySet<string> = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
const PATH_FIELDS = ["file_path", "notebook_path", "path"] as const;

const field = (input: unknown, name: string): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const value: unknown = Object.entries(input).find(([key]) => key === name)?.[1];
  return typeof value === "string" ? value : undefined;
};

const inside = (root: string, path: string): boolean => {
  const relative = posix.relative(root, path);
  return relative === "" || (!relative.startsWith("..") && !posix.isAbsolute(relative));
};

/** The real path of `path`, or of its nearest existing ancestor joined with the rest. */
const resolve = (realpath: (path: string) => string, path: string): string => {
  let head = path;
  const rest: string[] = [];
  for (;;) {
    try {
      return posix.join(realpath(head), ...rest.reverse());
    } catch {
      const parent = posix.dirname(head);
      if (parent === head) return path;
      rest.push(posix.basename(head));
      head = parent;
    }
  }
};

/** A path the call touches is, holds or lies inside a protected one. */
const touches = (paths: ReadonlyArray<string>, protectedPaths: ReadonlyArray<string>, holdsCounts: boolean): string | undefined =>
  protectedPaths.find((guarded) => paths.some((path) => inside(guarded, path) || (holdsCounts && inside(path, guarded))));

export const decideTool = (scope: ToolScope, call: ToolCall): ToolDecision => {
  const { bundle, cwd } = scope;
  const { spec } = bundle;
  const tool = call.tool === "Task" ? "Agent" : call.tool;

  // MCP: the servers and tools the agent's definition grants, as defined.
  if (tool.startsWith("mcp__")) {
    const mcp = /^mcp__([a-z][a-z0-9-]*)__(.+)$/.exec(tool);
    const server = Object.entries(spec.mcp).find(([name]) => name === mcp?.[1]);
    if (!mcp?.[1] || !server || !scope.mcpServers.has(mcp[1])) return deny(`MCP tool ${tool} is not granted`);
    const allow = server[1].allow;
    return allow === undefined || allow.includes(mcp[2] ?? "") ? ALLOWED : deny(`MCP tool ${tool} is not granted`);
  }

  // Credentials: a file tool may not read them, or write them or what later runs with them.
  const raw = [...PATH_FIELDS.map((name) => field(call.input, name)), field(call.input, "pattern")]
    .filter((value): value is string => value !== undefined && (value.startsWith("/") || !value.includes("*")));
  if (raw.length === 0 || (scope.unreadable === undefined && scope.unwritable === undefined)) return ALLOWED;
  const realpath = scope.realpath ?? realpathSync;
  const paths = raw.map((value) => posix.resolve(cwd, value.replace(/\*.*$/, "") || "."));
  const real = [...paths, ...paths.map((path) => resolve(realpath, path))];
  // Searching a directory that holds credentials (`Grep` over `/`) would read them too.
  const secret = touches(real, scope.unreadable ?? [], tool === "Grep" || tool === "Glob");
  if (secret !== undefined) return deny(`${secret} holds credentials; it is not readable by agents`);
  if (WRITING.has(tool)) {
    const guarded = touches(real, scope.unwritable ?? [], false);
    if (guarded !== undefined) return deny(`${guarded} is protected: it runs with credentials outside the sandbox`);
  }
  return ALLOWED;
};
