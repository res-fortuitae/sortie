import { AgentRegistry, StartRequestJson, type AgentBundle } from "@sortie/core";
import { TestSandboxes } from "@sortie/testing";
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { layerAgents } from "../agents/index.ts";
import { bundleRunner } from "../environments/runner-bundle.ts";
import { scenario, startEvent } from "../packages/session/test/harness.ts";

const textOf = (bundle: AgentBundle) => [
  bundle.instructions,
  ...Object.values(bundle.skills),
  ...Object.values(bundle.spec.subagents).flatMap(({ description, instructions }) => [description, instructions]),
];

const encodedFragment = (text: string) => JSON.stringify(text).slice(1, -1);

test("each registered agent's request contains only its own declarations and the runner contains none", async () => {
  const bundles = await Effect.runPromise(Effect.gen(function* () {
    const registry = yield* AgentRegistry;
    return yield* Effect.forEach(registry.list, ({ name }) => registry.get(name));
  }).pipe(Effect.provide(layerAgents)));
  const runner = new TextDecoder().decode(await Effect.runPromise(bundleRunner));
  // Uniqueness and runner isolation do not depend on the active session. Large skill libraries make
  // recomputing these checks for every agent needlessly multiply the work.
  const probes = bundles.map((bundle) => {
    const others = bundles.filter((item) => item !== bundle).flatMap(textOf);
    const fragments = new Set<string>();
    for (const text of textOf(bundle)) {
      const lines = text.split("\n").map((line) => line.trim()).filter((line) => line.length >= 24);
      for (const fragment of [text, ...lines]) {
        if (fragment.trim() && !others.some((other) => other.includes(fragment))) fragments.add(fragment);
      }
    }
    const encoded = [...fragments].map((fragment) => {
      const encoded = encodedFragment(fragment);
      expect(runner.includes(fragment) || runner.includes(encoded), bundle.spec.name).toBe(false);
      return encoded;
    });
    return { bundle, encoded };
  });
  for (const active of bundles) {
    const request = await scenario((session) => Effect.gen(function* () {
      yield* session.start(startEvent({ hints: { agent: active.spec.name } }));
      return (yield* (yield* TestSandboxes).started)[0]!.request;
    }), { agents: [active, ...bundles.filter((bundle) => bundle !== active)] });
    const encoded = Schema.encodeSync(StartRequestJson)(request);
    expect(request.agent.bundle).toEqual(active);
    for (const { bundle, encoded: fragments } of probes) {
      for (const fragment of fragments) {
        expect(encoded.includes(fragment), bundle.spec.name).toBe(bundle === active);
      }
    }
  }
});
