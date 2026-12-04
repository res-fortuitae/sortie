/** The docs environment's snapshot: the agent tooling only (Node, no Bun). See `../snapshot.ts`. */
import { agentSnapshot } from "../snapshot.ts";

export const DocsSnapshot = agentSnapshot("Docs", { type: "small", buildEnvironment: "sortie-build" });
