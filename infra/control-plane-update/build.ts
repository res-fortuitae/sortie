/** The control-plane Worker's bundle, built by Alchemy's own Worker bundler exactly as `Cloudflare.Worker` would. */
import { getToolingCompatibility } from "@alchemy.run/cloudflare/Workers/Compatibility";
import { WorkerBundle } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown";
import * as Effect from "effect/Effect";
import { resolve } from "node:path";

export const MAIN = resolve(import.meta.dir, "../../apps/control-plane/src/Worker.ts");

/** Only the class names matter to the virtual entry; the constructors live in the bundle. */
const exported = { kind: "durableObject", constructor: Effect.void, services: undefined } as never;

export const buildControlPlane = (options: {
  readonly stack: { readonly name: string; readonly stage: string };
  readonly compatibility: { readonly date: string; readonly flags: ReadonlyArray<string> };
  readonly durableObjects: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    const bundler = yield* WorkerBundle;
    return yield* bundler.build({
      id: "ControlPlane",
      main: MAIN,
      compatibility: getToolingCompatibility({ date: options.compatibility.date, flags: [...options.compatibility.flags] }, MAIN),
      entry: { kind: "effect", exports: Object.fromEntries(options.durableObjects.map((name) => [name, exported])) },
      stack: options.stack,
      extraOptions: undefined,
    });
  });
