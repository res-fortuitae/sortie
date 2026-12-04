/** `AgentDefinition` → `AgentBundle`: defaults, decoding, cross-field rules, hash. */
import { AgentBundle, AgentSpec, Crypto } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";
import type { AgentDefinition, AgentInput, SkillFiles } from "./Define.ts";

export class AgentConfigError extends Schema.TaggedError<AgentConfigError>()("AgentConfigError", {
  agent: Schema.String,
  issues: Schema.Array(Schema.String),
}) {
  override get message() {
    return `agent "${this.agent}": ${this.issues.join("; ")}`;
  }
}

const EDITING: ReadonlySet<string> = new Set(["Edit", "Write", "NotebookEdit"]);

/** Cross-field rules. */
const specIssues = (spec: AgentSpec): ReadonlyArray<string> => {
  const granted: ReadonlySet<string> = new Set(spec.tools.builtin);
  const hasSubagents = Object.keys(spec.subagents).length > 0;
  const issues: string[] = [];
  if (hasSubagents && !granted.has("Agent")) issues.push('subagents declared but "Agent" is not in tools.builtin');
  if (!hasSubagents && granted.has("Agent")) {
    issues.push('"Agent" granted without subagents (it would spawn unrestricted built-in ones)');
  }
  for (const rule of spec.tools.allow) {
    const tool = rule.split("(")[0] ?? rule;
    if (!granted.has(tool)) issues.push(`allow rule ${rule} names a tool not in tools.builtin`);
  }
  for (const [name, subagent] of Object.entries(spec.subagents)) {
    const extra = subagent.tools.filter((tool) => !granted.has(tool));
    if (extra.length > 0) issues.push(`subagent ${name} has tools its parent lacks: ${extra.join(", ")}`);
    if (subagent.tools.includes("Agent")) issues.push(`subagent ${name} may not spawn subagents`);
  }
  if (!spec.git.push && spec.tools.builtin.some((tool) => EDITING.has(tool))) {
    issues.push("editing tools granted but git.push is false: the work could never leave the VM");
  }
  if (spec.git.openPullRequest && !spec.git.push) issues.push("git.openPullRequest needs git.push");
  if (spec.handoffs.includes(spec.name)) issues.push("an agent cannot hand off to itself");
  return issues;
};

const SKILL_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const SKILL_PATH = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

const flattenSkills = (skills: Readonly<Record<string, SkillFiles>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(skills).flatMap(([name, files]) =>
      Object.entries(typeof files === "string" ? { "SKILL.md": files } : files).map(([path, text]) => [
        `${name}/${path}`,
        text,
      ]),
    ),
  );

/** Frontmatter must name the skill (as its directory) and describe it. */
const skillIssues = (skills: Readonly<Record<string, SkillFiles>>): ReadonlyArray<string> =>
  Object.entries(skills).flatMap(([name, files]) => {
    const all: Readonly<Record<string, string>> = typeof files === "string" ? { "SKILL.md": files } : files;
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(all["SKILL.md"] ?? "")?.[1] ?? "";
    const field = (key: string) => new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m").exec(frontmatter)?.[1];
    return [
      ...(SKILL_NAME.test(name) ? [] : [`skill name "${name}" is not valid`]),
      ...Object.keys(all)
        .filter((path) => !SKILL_PATH.test(path))
        .map((path) => `skill ${name}: path "${path}" is not valid`),
      ...(all["SKILL.md"] === undefined ? [`skill ${name} has no SKILL.md`] : []),
      ...(field("name") === name ? [] : [`skill ${name}: frontmatter name must be "${name}"`]),
      ...(field("description") ? [] : [`skill ${name}: frontmatter has no description`]),
    ];
  });

/** Draft-07 (what the SDK validates), with local `$ref`s kept resolvable. */
export const toOutputSchema = (result: Schema.Constraint): Record<string, unknown> => {
  const document = JsonSchema.toDocumentDraft07(Schema.toJsonSchemaDocument(result));
  return Object.keys(document.definitions).length === 0
    ? { ...document.schema }
    : { ...document.schema, definitions: document.definitions };
};

/** JSON with sorted object keys, so the hash does not depend on declaration order. */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

const withDefaults = (input: AgentInput): unknown => {
  const { instructions: _instructions, skills: _skills, result: _result, ...spec } = input;
  return {
    auth: "subscription",
    mcp: {},
    subagents: {},
    permissionMode: "dontAsk",
    repoConfig: "none",
    allowAgentSource: false,
    handoffs: [],
    git: { push: false, openPullRequest: false },
    repositories: [],
    limits: {},
    ...spec,
    tools: { allow: [], deny: [], ...spec.tools },
  };
};

export const compileAgent = (definition: AgentDefinition): Effect.Effect<AgentBundle, AgentConfigError> =>
  Effect.gen(function* () {
    const { input } = definition;
    const invalid = (issues: ReadonlyArray<string>) => new AgentConfigError({ agent: input.name, issues });
    const spec = yield* Schema.decodeUnknownEffect(AgentSpec, { onExcessProperty: "error" })(withDefaults(input)).pipe(
      Effect.mapError((error) => invalid([error.message])),
    );
    const skills = input.skills ?? {};
    const issues = [...specIssues(spec), ...skillIssues(skills)];
    if (issues.length > 0) return yield* invalid(issues);
    const content = {
      spec,
      instructions: input.instructions.trim(),
      skills: flattenSkills(skills),
      outputSchema: input.result === undefined ? null : toOutputSchema(input.result),
    };
    const hash = yield* Crypto.sha256Hex(canonicalJson(content));
    return yield* Schema.decodeUnknownEffect(AgentBundle)({ ...content, hash }).pipe(
      Effect.mapError((error) => invalid([error.message])),
    );
  });
