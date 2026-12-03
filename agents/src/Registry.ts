import { type AgentBundle, AgentRegistry, UnknownAgent } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AgentConfigError, compileAgent } from "./Compile.ts";
import type { AgentDefinition } from "./Define.ts";

const registryIssues = (bundles: ReadonlyArray<AgentBundle>): ReadonlyArray<AgentConfigError> => {
  const names = bundles.map((bundle) => bundle.spec.name);
  return bundles.flatMap(({ spec }, index) => {
    const issues = [
      ...(names.indexOf(spec.name) === index ? [] : ["duplicate agent name"]),
      ...spec.handoffs.filter((target) => !names.includes(target)).map((target) => `handoff to unknown agent "${target}"`),
    ];
    return issues.length > 0 ? [new AgentConfigError({ agent: spec.name, issues })] : [];
  });
};

/** Compile every definition; any invalid one fails the layer. */
export const layerAgentRegistry = (
  definitions: ReadonlyArray<AgentDefinition>,
  defaultName: string,
): Layer.Layer<AgentRegistry, AgentConfigError> =>
  Layer.effect(
    AgentRegistry,
    Effect.gen(function* () {
      const bundles = yield* Effect.forEach(definitions, compileAgent);
      const [issue] = registryIssues(bundles);
      if (issue) return yield* issue;
      const byName: ReadonlyMap<string, AgentBundle> = new Map(bundles.map((bundle) => [bundle.spec.name, bundle]));
      const fallback = byName.get(defaultName);
      if (!fallback) return yield* new AgentConfigError({ agent: defaultName, issues: ["default agent is not declared"] });
      return AgentRegistry.of({
        get: (name) => {
          const bundle = byName.get(name);
          return bundle
            ? Effect.succeed(bundle)
            : Effect.fail(new UnknownAgent({ agent: name, known: Array.from(byName.keys()) }));
        },
        defaultAgent: fallback.spec.name,
        list: bundles.map(({ spec }) => ({
          name: spec.name,
          description: spec.description,
          environment: spec.environment,
        })),
      });
    }),
  );
