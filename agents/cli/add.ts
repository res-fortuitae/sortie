/** Local scaffolding only; never imported into the Worker. */
import { AgentName, Effort, ModelId } from "@sortie/core";
import * as Schema from "effect/Schema";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const templates = ["coder", "planner", "reviewer"] as const;
type Template = typeof templates[number];
export interface AddAgentOptions {
  readonly name: string;
  readonly template: Template;
  readonly model?: string;
  readonly effort?: string;
  readonly description?: string;
}

export const HELP = `Usage: bun run agent:add <name> [options]

Create and register a named agent from an existing role template.

Options:
  --template <coder|planner|reviewer>  Role to copy (default: coder)
  --model <model>                     Override the template's main model
  --effort <low|medium|high|xhigh|max> Override its reasoning effort
  --description <text>               Description shown in agent listings
  --help                             Show this help

Examples:
  bun run agent:add debugger
  bun run agent:add architect --template planner --model opus
  bun run agent:add security-reviewer --template reviewer --model sonnet

Templates copy their instructions, skills, subagents, repository access,
MCP permissions and handoffs. Edit agents/<name>/ before deploying.
`;

export const parseOptions = (args: readonly string[]): AddAgentOptions => {
  const [name, ...rest] = args;
  if (!name || name.startsWith("-")) throw new Error("Provide an agent name. Run bun run agent:add --help for usage.");
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]!;
    if (!["--template", "--model", "--effort", "--description"].includes(key)) throw new Error(`Unknown option: ${key}`);
    const value = rest[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}`);
    if (flags.has(key)) throw new Error(`Repeated option: ${key}`);
    flags.set(key, value);
  }
  const options: AddAgentOptions = {
    name,
    template: (flags.get("--template") ?? "coder") as Template,
    ...(flags.has("--model") ? { model: flags.get("--model")! } : {}),
    ...(flags.has("--effort") ? { effort: flags.get("--effort")! } : {}),
    ...(flags.has("--description") ? { description: flags.get("--description")! } : {}),
  };
  validate(options);
  return options;
};

const validate = (options: AddAgentOptions) => {
  if (!Schema.is(AgentName)(options.name)) throw new Error("Agent names must be 2–32 characters: lowercase letters, digits or hyphens, starting with a letter.");
  if (!templates.includes(options.template)) throw new Error(`Unknown template: ${options.template}. Choose coder, planner or reviewer.`);
  if (options.model !== undefined && !Schema.is(ModelId)(options.model)) throw new Error(`Unsupported model: ${options.model}`);
  if (options.effort !== undefined && !Schema.is(Effort)(options.effort)) throw new Error(`Unsupported effort: ${options.effort}`);
  if (options.description !== undefined && !options.description.trim()) throw new Error("Description must not be empty.");
};

/** root is injectable so verification can scaffold in a disposable checkout. */
export const addAgent = async (root: string, options: AddAgentOptions): Promise<string> => {
  validate(options);
  const directory = join(root, "agents", options.name);
  const indexPath = join(root, "agents", "index.ts");
  const index = await readFile(indexPath, "utf8");
  const alias = `agent_${options.name.replaceAll("-", "_")}`;
  const list = /export const agents: ReadonlyArray<AgentDefinition> = \[([\s\S]*?)\];/;
  if (!list.test(index) || !/^import /m.test(index)) throw new Error("Cannot locate the agent registry in agents/index.ts; nothing was changed.");
  if (new RegExp(`\\b${alias}\\b`).test(index) || index.includes(`./${options.name}/agent.ts`)) throw new Error(`Agent ${options.name} is already registered.`);
  const sourceDirectory = join(root, "agents", options.template);
  const source = await readFile(join(sourceDirectory, "agent.ts"), "utf8");
  let declaration = source;
  for (const [key, value] of Object.entries({ name: options.name, model: options.model, effort: options.effort, description: options.description })) {
    if (value === undefined) continue;
    const field = new RegExp(`^  ${key}: .+,$`, "m");
    if (!field.test(declaration)) throw new Error(`Template has no editable ${key} field; nothing was changed.`);
    declaration = declaration.replace(field, () => `  ${key}: ${JSON.stringify(value)},`);
  }
  const registered = index
    .replace(/^import /m, `import ${alias} from "./${options.name}/agent.ts";\nimport `)
    .replace(list, (_, current: string) => {
      const entries = current.trim().replace(/,\s*$/, "");
      return `export const agents: ReadonlyArray<AgentDefinition> = [${entries}${entries ? ", " : ""}${alias}];`;
    });
  // Exclusive creation prevents overwriting an existing agent, including a partial one.
  try { await mkdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`agents/${options.name} already exists; nothing was changed.`);
    throw error;
  }
  try {
    await cp(sourceDirectory, directory, { recursive: true, filter: (path) => !path.split(/[\\/]/).includes(".tsbuild") });
    await writeFile(join(directory, "agent.ts"), declaration);
    if (await readFile(indexPath, "utf8") !== index) throw new Error("Agent registry changed while scaffolding; retry the command.");
    await writeFile(indexPath, registered);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return directory;
};

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--help") console.log(HELP);
    else {
      const options = parseOptions(args);
      const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
      await addAgent(root, options);
      console.log(`Created agents/${options.name}/ from ${options.template} and registered it in agents/index.ts.\n\nEdit agents/${options.name}/instructions.md and agent.ts, then run:\n  bun run typecheck\n  bun test agents/test\n  bunx alchemy deploy --stage prod --env-file .env.prod --yes\n\nAfter deployment, use @Sortie ${options.name} <task> in Linear or /agent ${options.name} <task> in Slack.`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not create agent.");
    process.exitCode = 1;
  }
}
