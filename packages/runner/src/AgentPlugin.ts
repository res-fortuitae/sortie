/** Writes an agent's skills as a local Claude plugin, outside the repository. */
import type { AgentBundle } from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { AgentFailure } from "./AgentRunner.ts";
import { Host } from "./Host.ts";

export class AgentPlugin extends Context.Service<
  AgentPlugin,
  {
    /** The plugin's directory; `null` for an agent without skills. */
    readonly write: (bundle: AgentBundle) => Effect.Effect<string | null, AgentFailure>;
  }
>()("@sortie/runner/AgentPlugin") {}

const SKILL_PATH = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;

export const layerAgentPlugin: Layer.Layer<AgentPlugin, never, Host | FileSystem.FileSystem | Path.Path> = Layer.effect(
  AgentPlugin,
  Effect.gen(function* () {
    const host = yield* Host;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const write = (file: string, text: string) =>
      fs
        .makeDirectory(path.dirname(file), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(file, text)));
    return AgentPlugin.of({
      write: (bundle) =>
        Effect.gen(function* () {
          const skills = Object.entries(bundle.skills);
          if (skills.length === 0) return null;
          const invalid = skills.find(([name]) => !SKILL_PATH.test(name));
          if (invalid) return yield* new AgentFailure({ message: `invalid skill path ${invalid[0]}` });
          const dir = path.join(host.pluginsDir, bundle.hash);
          // Only what this bundle holds may be in the plugin.
          yield* fs.remove(dir, { recursive: true, force: true });
          yield* write(
            path.join(dir, ".claude-plugin", "plugin.json"),
            JSON.stringify({ name: bundle.spec.name, description: bundle.spec.description }),
          );
          yield* Effect.forEach(skills, ([name, text]) => {
            const file = path.join(dir, "skills", name);
            return write(file, text).pipe(
              // Packaged helpers call one another directly; materialization never runs them.
              Effect.andThen(text.startsWith("#!") ? fs.chmod(file, 0o700) : Effect.void),
            );
          }, {
            discard: true,
          });
          return dir;
        }).pipe(
          Effect.catchTag("PlatformError", (error) =>
            Effect.fail(new AgentFailure({ message: `cannot write the agent's skills: ${error.message}` })),
          ),
        ),
    });
  }),
);
