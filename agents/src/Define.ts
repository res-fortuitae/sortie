/**
 * Declaring an agent. One directory per agent:
 *
 *   agents/<name>/agent.ts            export default defineAgent({...})
 *   agents/<name>/instructions.md     the role prompt
 *   agents/<name>/skills/<skill>/SKILL.md (and any files beside it)
 *
 * Markdown is imported with `?raw`, which Bun and Alchemy's bundler both
 * inline as a string, so nothing reads the filesystem at run time.
 */
import type { AgentSpec } from "@sortie/core";
import type * as Schema from "effect/Schema";

type Encoded = typeof AgentSpec.Encoded;

/** A skill: the text of its `SKILL.md`, or every file of it by relative path. */
export type SkillFiles = string | Readonly<Record<string, string>>;

/** What an agent must say; the rest has restrictive defaults (see `compileAgent`). */
export interface AgentInput
  extends Pick<Encoded, "name" | "description" | "environment" | "model">,
    Partial<Omit<Encoded, "name" | "description" | "environment" | "model" | "tools">> {
  readonly tools: Pick<Encoded["tools"], "builtin"> & Partial<Encoded["tools"]>;
  /** Text of `instructions.md`. */
  readonly instructions: string;
  readonly skills?: Readonly<Record<string, SkillFiles>>;
  /** Schema of the structured result. */
  readonly result?: Schema.Constraint;
}

export interface AgentDefinition {
  readonly _tag: "AgentDefinition";
  readonly input: AgentInput;
}

/** Typed declaration only; everything is checked by `compileAgent`. */
export const defineAgent = (input: AgentInput): AgentDefinition => ({ _tag: "AgentDefinition", input });
