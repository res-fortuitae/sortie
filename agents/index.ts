/**
 * Every agent this deployment knows. Worker-safe: markdown is inlined by the
 * bundler and nothing here touches the filesystem.
 */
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

export const agents: ReadonlyArray<AgentDefinition> = [planner, coder, reviewer];

/** Used by triggers that cannot name an agent. */
export const defaultAgentName = "coder";

export const layerAgents: Layer.Layer<AgentRegistry, AgentConfigError> = layerAgentRegistry(agents, defaultAgentName);

export const layerMcp: Layer.Layer<McpServerRegistry> = layerMcpServers(mcpServers);
