import { afterEach, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { addAgent, parseOptions } from "../cli/add.ts";
import { agents } from "../index.ts";
import { compileAgent } from "../src/Compile.ts";
import type { AgentDefinition } from "../src/Define.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "sortie-agent-add-"));
  roots.push(root);
  const source = resolve(import.meta.dir, "..");
  await cp(source, join(root, "agents"), {
    recursive: true,
    filter: (path) => !["test", "cli", ".tsbuild", "node_modules"].includes(relative(source, path).split("/")[0]!),
  });
  await symlink(resolve(import.meta.dir, "../../node_modules"), join(root, "node_modules"), "dir");
  return root;
};

test("scaffolds all templates into compilable registered agents, preserving role permissions and assets", async () => {
  const root = await fixture();
  for (const template of ["coder", "planner", "reviewer"] as const) {
    const name = `custom-${template}`;
    await addAgent(root, { name, template, model: "haiku", effort: "low", description: "Custom role" });
    const definition = (await import(pathToFileURL(join(root, "agents", name, "agent.ts")).href)).default as AgentDefinition;
    const original = (await import(pathToFileURL(join(root, "agents", template, "agent.ts")).href)).default as AgentDefinition;
    const bundle = await Effect.runPromise(compileAgent(definition));
    const base = await Effect.runPromise(compileAgent(original));
    expect(bundle.spec).toMatchObject({ name, model: "haiku", effort: "low", description: "Custom role" });
    expect(bundle.spec.tools).toEqual(base.spec.tools);
    expect(bundle.spec.mcp).toEqual(base.spec.mcp);
    expect(bundle.spec.git).toEqual(base.spec.git);
    expect(bundle.skills).toEqual(base.skills);
    expect(bundle.instructions).toBe(base.instructions);
    expect(bundle.spec.subagents).toEqual(base.spec.subagents);
  }
  const registry = await import(pathToFileURL(join(root, "agents", "index.ts")).href);
  expect(registry.agents.map((agent: AgentDefinition) => agent.input.name)).toEqual([
    ...agents.map((agent) => agent.input.name), "custom-coder", "custom-planner", "custom-reviewer",
  ]);
  expect(registry.defaultAgentName).toBe("coder");
});

test("refuses duplicates and invalid input without changing the registry or existing files", async () => {
  const root = await fixture();
  const path = join(root, "agents", "index.ts");
  const before = await readFile(path, "utf8");
  await expect(addAgent(root, { name: "coder", template: "coder" })).rejects.toThrow("already registered");
  await mkdir(join(root, "agents", "unfinished"));
  await writeFile(join(root, "agents", "unfinished", "keep.md"), "keep");
  await expect(addAgent(root, { name: "unfinished", template: "coder" })).rejects.toThrow("already exists");
  expect(await readFile(join(root, "agents", "unfinished", "keep.md"), "utf8")).toBe("keep");
  for (const args of [["../escape"], ["x"], ["NewAgent"], ["valid-agent", "--model", "gpt-9"], ["valid-agent", "--template", "unknown"], ["valid-agent", "--effort"], ["valid-agent", "--force"], ["valid-agent", "--model", "opus", "--model", "sonnet"]]) {
    expect(() => parseOptions(args)).toThrow();
  }
  expect(await readFile(path, "utf8")).toBe(before);
});

test("a named coder inherits the main model and retains the explorer's own model", async () => {
  const root = await fixture();
  const options = parseOptions(["debugger"]);
  expect(options).toEqual({ name: "debugger", template: "coder" });
  await addAgent(root, options);
  const source = await readFile(join(root, "agents", "debugger", "agent.ts"), "utf8");
  expect(source).toContain('model: "sonnet"');
  expect(source).toContain('model: "haiku"');
  const registry = await readFile(join(root, "agents", "index.ts"), "utf8");
  await expect(addAgent(root, options)).rejects.toThrow("already registered");
  expect(await readFile(join(root, "agents", "index.ts"), "utf8")).toBe(registry);
});
