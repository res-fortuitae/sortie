import * as AWS from "@alchemy.run/aws";
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import { DocsAgentVm, environments, SampleAgentVm } from "../index.ts";
import { EnvironmentImagesLive } from "../images.ts";

// Compile-time checks: an EnvironmentSpec's `image` is accepted by the
// per-image bindings exactly like the class itself.
export const bindAll = Effect.gen(function* () {
  for (const env of environments) {
    yield* AWS.Lambda.RunMicrovm(env.image);
    yield* AWS.Lambda.GetMicrovm(env.image);
    yield* AWS.Lambda.CreateAuthToken(env.image);
    yield* AWS.Lambda.TerminateMicrovm(env.image);
    yield* AWS.Lambda.ListMicrovms(env.image);
  }
  yield* AWS.Lambda.RunMicrovm(SampleAgentVm);
});

export const imagesLayer: Layer.Layer<SampleAgentVm | DocsAgentVm, never, unknown> = EnvironmentImagesLive;

test("environment images are the declared classes", () => {
  expect(environments.map((e) => e.image.LogicalId)).toEqual(["SampleAgentVm", "DocsAgentVm"]);
});
