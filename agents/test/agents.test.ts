import { AgentRegistry, McpServerRegistry } from "@sortie/core";
import { environments } from "@sortie/environments";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  type AgentInput,
  agents,
  canonicalJson,
  compileAgent,
  defaultAgentName,
  defineAgent,
  layerAgentRegistry,
  layerAgents,
  layerMcp,
  toOutputSchema,
} from "../index.ts";

const root = join(import.meta.dir, "..");
const bundles = await Effect.runPromise(Effect.forEach(agents, compileAgent));

const base: AgentInput = {
  name: "tester",
  description: "d",
  environment: "sample",
  model: "sonnet",
  instructions: "Test.",
  tools: { builtin: ["Read"] },
};
const issues = (input: Partial<AgentInput>) =>
  Effect.runPromise(compileAgent(defineAgent({ ...base, ...input })).pipe(Effect.flip)).then((error) => error.message);

describe("declared agents", () => {
  test("every agent directory is registered under its own name", () => {
    const directories = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && readdirSync(join(root, entry.name)).includes("agent.ts"))
      .map((entry) => entry.name);
    expect<string[]>(bundles.map((bundle) => bundle.spec.name).sort()).toEqual(directories.sort());
  });

  test("instructions and every skill file on disk are in the bundle, and nothing else", () => {
    for (const bundle of bundles) {
      const directory = join(root, bundle.spec.name);
      expect(bundle.instructions).toBe(readFileSync(join(directory, "instructions.md"), "utf8").trim());
      const skills = join(directory, "skills");
      const files = readdirSync(skills, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name));
      expect(bundle.skills).toEqual(
        Object.fromEntries(files.map((file) => [relative(skills, file), readFileSync(file, "utf8")])),
      );
    }
  });

  test("production agents cover the organization including the opted-in agent source", () => {
    for (const { spec } of bundles) {
      expect(spec.repoConfig).toBe("none");
      expect(spec.repositories).toEqual(["res-fortuitae/*", "StvyaSharma/*"]);
      expect(spec.allowAgentSource).toBe(true);
    }
  });

  test("all agents can read Linear and GitHub while reviewer cannot write", () => {
    for (const { spec } of bundles) {
      expect(Object.keys(spec.mcp)).toContain("linear");
      expect(Object.keys(spec.mcp)).toContain("github");
    }
    const reviewer = bundles.find(({ spec }) => spec.name === "reviewer")!.spec;
    const grants = Object.fromEntries(Object.entries(reviewer.mcp));
    expect(grants.github?.allow).toContain("get_pull_request");
    expect(grants.github?.allow).not.toContain("create_issue");
    expect(grants.linear?.allow).toContain("get_issue");
    expect(grants.linear?.allow).not.toContain("create_issue");
  });

  test("environments and MCP servers exist", async () => {
    const ids = environments.map((environment) => environment.id);
    const registry = await Effect.runPromise(McpServerRegistry.pipe(Effect.provide(layerMcp)));
    for (const { spec } of bundles) {
      expect(ids).toContain(spec.environment);
      for (const server of Object.keys(spec.mcp)) await Effect.runPromise(registry.get(server));
    }
  });

  test("MCP server names are unique", async () => {
    const registry = await Effect.runPromise(McpServerRegistry.pipe(Effect.provide(layerMcp)));
    const names = registry.list.map((server) => server.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test("only agents that push may edit, and bundles are plain JSON", () => {
    for (const bundle of bundles) {
      const edits = bundle.spec.tools.builtin.some((tool) => ["Edit", "Write"].includes(tool));
      expect(bundle.spec.git.push).toBe(edits);
      expect(JSON.parse(JSON.stringify(bundle))).toEqual(bundle);
    }
  });

  test("output schemas are draft-07 without dangling references", () => {
    for (const bundle of bundles) {
      const text = JSON.stringify(bundle.outputSchema);
      expect(bundle.outputSchema).toMatchObject({ type: "object" });
      expect(text).not.toContain("2020-12");
      const references = Array.from(text.matchAll(/"\$ref":"#\/definitions\/([^"]+)"/g), (match) => match[1]!);
      for (const reference of references) expect(bundle.outputSchema).toHaveProperty(["definitions", reference]);
      expect(text.match(/"\$ref"/g)?.length ?? 0).toBe(references.length);
    }
  });

  test("shipped result arrays remain valid for the API's 2020-12 tool-schema validation", () => {
    const tuplePaths = (value: unknown, path = ""): string[] => {
      if (value === null || typeof value !== "object") return [];
      return Object.entries(value).flatMap(([key, child]) => [
        ...(key === "items" && Array.isArray(child) ? [`${path}/items`] : []),
        ...tuplePaths(child, `${path}/${key}`),
      ]);
    };
    for (const bundle of bundles) expect(tuplePaths(bundle.outputSchema), bundle.spec.name).toEqual([]);
  });
});

describe("registry", () => {
  const get = (name: string) =>
    AgentRegistry.pipe(
      Effect.flatMap((registry) => registry.get(name)),
      Effect.provide(layerAgents),
    );

  test("resolves by exact name and never falls back", async () => {
    expect((await Effect.runPromise(get("reviewer"))).spec.name).toBe("reviewer" as never);
    for (const name of ["Reviewer", "nope", "", "toString"]) {
      const error = await Effect.runPromise(Effect.flip(get(name)));
      expect(error).toMatchObject({ _tag: "UnknownAgent", agent: name, known: bundles.map(({ spec }) => spec.name) });
    }
  });

  test("the default agent exists and the list is public data", async () => {
    const registry = await Effect.runPromise(AgentRegistry.pipe(Effect.provide(layerAgents)));
    expect<string>(registry.defaultAgent).toBe(defaultAgentName);
    expect(registry.list.map((agent) => agent.environment)).toEqual(bundles.map(({ spec }) => spec.environment));
  });

  const build = (definitions: ReadonlyArray<AgentInput>, fallback = "tester") =>
    Effect.runPromise(
      AgentRegistry.pipe(
        Effect.provide(layerAgentRegistry(definitions.map(defineAgent), fallback)),
        Effect.flip,
      ),
    ).then((error) => error.message);

  test("duplicates, dangling handoffs and a missing default fail the layer", async () => {
    expect(await build([base, base])).toContain("duplicate agent name");
    expect(await build([{ ...base, handoffs: ["ghost"] }])).toContain('handoff to unknown agent "ghost"');
    expect(await build([base], "ghost")).toContain("default agent is not declared");
  });
});

describe("compileAgent", () => {
  test("rejects what the schema cannot allow", async () => {
    expect(await issues({ name: "Bad Name" })).toContain("name");
    expect(await issues({ model: "gpt-9" })).toContain("model");
    expect(await issues({ instructions: "  " })).toContain("instructions");
    expect(await issues({ permissionMode: "bypassPermissions" as never })).toContain("permissionMode");
    expect(await issues({ surprise: 1 } as never)).toContain("surprise");
  });

  test("rejects inconsistent tool grants", async () => {
    expect(await issues({ tools: { builtin: ["Read"], allow: ["Bash(ls)"] } })).toContain("not in tools.builtin");
    expect(await issues({ tools: { builtin: ["Read", "Agent"] } })).toContain("without subagents");
    expect(await issues({ tools: { builtin: ["Read", "Edit"] } })).toContain("git.push is false");
    const subagents = { helper: { description: "d", instructions: "i", tools: ["Bash"] as const } };
    expect(await issues({ tools: { builtin: ["Read", "Agent"] }, subagents })).toContain("its parent lacks: Bash");
    expect(await issues({ subagents })).toContain('"Agent" is not in tools.builtin');
    expect(await issues({ handoffs: ["tester"] })).toContain("itself");
  });

  test("rejects skills the SDK would not load, and paths that escape", async () => {
    expect(await issues({ skills: { triage: "no frontmatter" } })).toContain('frontmatter name must be "triage"');
    const text = "---\nname: triage\ndescription: d\n---\n";
    expect(await issues({ skills: { triage: { "SKILL.md": text, "../evil": "x" } } })).toContain("not valid");
    expect(await issues({ skills: { triage: { "SKILL.md": text, "a/../../evil": "x" } } })).toContain("not valid");
    expect(await issues({ skills: { triage: { "notes.md": "x" } } })).toContain("no SKILL.md");
  });

  test("the hash follows content, not key order", async () => {
    const hash = (input: Partial<AgentInput>) =>
      Effect.runPromise(compileAgent(defineAgent({ ...base, ...input }))).then((bundle) => bundle.hash);
    const original = await hash({});
    expect(await hash({ limits: {} })).toBe(original);
    expect(await hash({ instructions: "Other." })).not.toBe(original);
    expect(canonicalJson({ b: [1, { d: 1, c: 2 }], a: "x" })).toBe('{"a":"x","b":[1,{"c":2,"d":1}]}');
  });

  test("a recursive result keeps its definitions", () => {
    interface Node {
      readonly children: ReadonlyArray<Node>;
    }
    const Node: Schema.Codec<Node> = Schema.Struct({
      children: Schema.Array(Schema.suspend((): Schema.Codec<Node> => Node)),
    }).annotate({ identifier: "Node" });
    expect(toOutputSchema(Node)).toHaveProperty("definitions");
  });
});
