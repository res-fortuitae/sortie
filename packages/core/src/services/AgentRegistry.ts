import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AgentBundle, AgentName } from "../Agent.ts";

export class UnknownAgent extends Schema.TaggedError<UnknownAgent>()("UnknownAgent", {
  agent: Schema.String,
  known: Schema.Array(Schema.String),
}) {
  override get message() {
    return `No agent named "${this.agent}". Known: ${this.known.join(", ")}.`;
  }
}

export interface AgentSummary {
  readonly name: AgentName;
  readonly description: string;
  readonly environment: string;
}

export class AgentRegistry extends Context.Service<
  AgentRegistry,
  {
    /** Exact name. Never falls back to another agent. */
    readonly get: (name: string) => Effect.Effect<AgentBundle, UnknownAgent>;
    /** For triggers that cannot name an agent. */
    readonly defaultAgent: AgentName;
    readonly list: ReadonlyArray<AgentSummary>;
  }
>()("@sortie/core/AgentRegistry") {}
