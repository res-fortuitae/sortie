/**
 * Every agent this deployment knows. Worker-safe: markdown is inlined by the
 * bundler and nothing here touches the filesystem.
 */
import agent_alex from "./alex/agent.ts";
import agent_hugo from "./hugo/agent.ts";
import agent_jeff from "./jeff/agent.ts";
import agent_clara from "./clara/agent.ts";
import agent_iris from "./iris/agent.ts";
import agent_vera from "./vera/agent.ts";
import agent_milo from "./milo/agent.ts";
import agent_nora from "./nora/agent.ts";
import agent_felix from "./felix/agent.ts";
import { AgentRegistry, layerMcpServers, type McpServerRegistry } from "@sortie/core";
import type * as Layer from "effect/Layer";
import coder from "./coder/agent.ts";
import { mcpServers } from "./mcp.ts";
import planner from "./planner/agent.ts";
import reviewer from "./reviewer/agent.ts";
import type { AgentConfigError } from "./src/Compile.ts";
import type { AgentDefinition } from "./src/Define.ts";
import { layerAgentRegistry } from "./src/Registry.ts";

export * from "./src/Compile.ts";
export * from "./src/Define.ts";
export * from "./src/Registry.ts";
export * from "./results.ts";
export { mcpServers } from "./mcp.ts";

export const agents: ReadonlyArray<AgentDefinition> = [planner, coder, reviewer, agent_felix, agent_nora, agent_milo, agent_vera, agent_iris, agent_clara, agent_jeff, agent_hugo, agent_alex];

/** Used by triggers that cannot name an agent. */
export const defaultAgentName = "coder";

export const layerAgents: Layer.Layer<AgentRegistry, AgentConfigError> = layerAgentRegistry(agents, defaultAgentName);

export const layerMcp = (linearWorkspace: string): Layer.Layer<McpServerRegistry> => layerMcpServers(mcpServers(linearWorkspace));
