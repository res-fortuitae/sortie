import agent_hugo_review from "./hugo-review/agent.ts";
import agent_hugo_research from "./hugo-research/agent.ts";
import agent_planner_research from "./planner-research/agent.ts";
import agent_nora_review from "./nora-review/agent.ts";
import agent_iris_review from "./iris-review/agent.ts";
import agent_milo_review from "./milo-review/agent.ts";
import agent_felix_review from "./felix-review/agent.ts";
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

export const agents: ReadonlyArray<AgentDefinition> = [planner, coder, reviewer, agent_felix, agent_nora, agent_milo, agent_vera, agent_iris, agent_clara, agent_jeff, agent_hugo, agent_alex, agent_felix_review, agent_milo_review, agent_iris_review, agent_nora_review, agent_hugo_review, agent_hugo_research, agent_planner_research];

/** Used by triggers that cannot name an agent. */
export const defaultAgentName = "coder";

export const layerAgents: Layer.Layer<AgentRegistry, AgentConfigError> = layerAgentRegistry(agents, defaultAgentName);

export const layerMcp: Layer.Layer<McpServerRegistry> = layerMcpServers(mcpServers);
