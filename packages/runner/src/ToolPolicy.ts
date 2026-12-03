/**
 * What an agent may call, decided per tool call (the SDK's `PreToolUse`
 * hook). It repeats the SDK's own tool options on purpose: those differ by
 * permission mode, and this one also covers subagents, paths and scoped Bash
 * rules. The VM remains the boundary.
 */
import type { AgentBundle } from "@sortie/core";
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
}

const ALLOWED: ToolDecision = { allowed: true };
const deny = (reason: string): ToolDecision => ({ allowed: false, reason });

const EDITING: ReadonlySet<string> = new Set(["Edit", "Write", "NotebookEdit"]);
/** The SDK's own tool behind `outputFormat`. */
const STRUCTURED_OUTPUT = "StructuredOutput";
const ALIASES: Readonly<Record<string, string>> = { Task: "Agent", MultiEdit: "Edit" };

const field = (input: unknown, name: string): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const value: unknown = Object.entries(input).find(([key]) => key === name)?.[1];
  return typeof value === "string" ? value : undefined;
};

/** `path` is strictly inside `root` and not in its `.git`. Lexical. */
export const isWritablePath = (root: string, path: string): boolean => {
  const relative = posix.relative(root, posix.resolve(root, path));
  return relative !== "" && !relative.startsWith("..") && !relative.split("/").includes(".git");
};

/** Argument patterns of a tool's rules; `null` is the bare tool. */
export const rulePatterns = (rules: ReadonlyArray<string>, tool: string): ReadonlyArray<string | null> =>
  rules.flatMap((rule) => {
    if (rule === tool) return [null];
    return rule.startsWith(`${tool}(`) && rule.endsWith(")") ? [rule.slice(tool.length + 1, -1)] : [];
  });

/** Claude Code rule syntax: `*` matches anything, a final ` *` or `:*` also nothing. */
export const matchesPattern = (pattern: string, command: string): boolean => {
  const prefix = /^(.*?)(?: \*|:\*)$/s.exec(pattern)?.[1];
  const body = (prefix ?? pattern)
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${prefix === undefined ? "" : "(?:\\s.*)?"}$`, "s").test(command);
};

const SHELL_SYNTAX = /[;&|<>`$\n\r]/;
/** Options that make an otherwise reading git command write or run something. */
const GIT_ESCAPES = /(?:^|\s)(?:--output(?:=|\s|$)|--ext-diff|--textconv)/;

const decideBash = (bundle: AgentBundle, command: string): ToolDecision => {
  const { allow, deny: denied } = bundle.spec.tools;
  const segments = command.split(/[;&|\n\r]+|\$\(|`/).map((part) => part.trim().replace(/^(?:\w+=\S*\s+)+/, ""));
  for (const pattern of rulePatterns(denied, "Bash")) {
    if (pattern === null || segments.some((segment) => matchesPattern(pattern, segment))) {
      return deny(`this agent may not run: ${pattern ?? "Bash"}`);
    }
  }
  const patterns = rulePatterns(allow, "Bash");
  if (patterns.includes(null) && bundle.spec.permissionMode !== "plan") return ALLOWED;
  const scoped = patterns.filter((pattern) => pattern !== null);
  const simple = command.trim();
  if (SHELL_SYNTAX.test(simple) || GIT_ESCAPES.test(simple)) {
    return deny("this agent may only run single, read-only commands");
  }
  return scoped.some((pattern) => matchesPattern(pattern, simple))
    ? ALLOWED
    : deny(`this agent may only run: ${scoped.join(", ") || "nothing"}`);
};

export const decideTool = (scope: ToolScope, call: ToolCall): ToolDecision => {
  const { bundle, cwd } = scope;
  const { spec } = bundle;
  const tool = ALIASES[call.tool] ?? call.tool;

  const mcp = /^mcp__([a-z][a-z0-9-]*)__(.+)$/.exec(tool);
  if (tool.startsWith("mcp__")) {
    const server = Object.entries(spec.mcp).find(([name]) => name === mcp?.[1]);
    if (call.subagent !== undefined || !mcp?.[1] || !server || !scope.mcpServers.has(mcp[1])) {
      return deny(`MCP tool ${tool} is not granted`);
    }
    const allow = server[1].allow;
    return allow === undefined || allow.includes(mcp[2] ?? "") ? ALLOWED : deny(`MCP tool ${tool} is not granted`);
  }

  if (tool === STRUCTURED_OUTPUT) return ALLOWED;
  if (tool === "Skill" && call.subagent === undefined) {
    return Object.keys(bundle.skills).length > 0 ? ALLOWED : deny("this agent has no skills");
  }

  const subagent =
    call.subagent === undefined
      ? undefined
      : Object.entries(spec.subagents).find(([name]) => name === call.subagent)?.[1];
  if (call.subagent !== undefined && subagent === undefined) return deny(`unknown subagent ${call.subagent}`);
  const granted: ReadonlyArray<string> = spec.tools.builtin;
  if (!granted.includes(tool) || (subagent && !subagent.tools.some((name) => name === tool))) {
    return deny(`tool ${tool} is not granted`);
  }

  if (tool === "Agent") {
    const type = field(call.input, "subagent_type");
    return type !== undefined && Object.keys(spec.subagents).includes(type)
      ? ALLOWED
      : deny(`subagents: ${Object.keys(spec.subagents).join(", ")}`);
  }
  if (EDITING.has(tool)) {
    if (spec.permissionMode === "plan") return deny("this agent plans; it does not edit");
    const path = field(call.input, "file_path") ?? field(call.input, "notebook_path");
    return path !== undefined && isWritablePath(cwd, path) ? ALLOWED : deny(`writes are limited to ${cwd}`);
  }
  if (tool === "Bash") return decideBash(bundle, field(call.input, "command") ?? "");
  return ALLOWED;
};
