/** What the runner takes from the machine it runs on. */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AGENT_PLUGINS_DIR, CLAUDE_CONFIG_DIR } from "./Sandbox.ts";

/** The only variables a child process may inherit. */
export const INHERITED_VARIABLES = ["PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"] as const;

export class Host extends Context.Service<
  Host,
  {
    /** Allowlisted base environment of child processes. */
    readonly env: Readonly<Record<string, string>>;
    readonly pluginsDir: string;
    readonly claudeConfigDir: string;
    /** Overrides the `claude` binary bundled with the SDK. */
    readonly claudeExecutable: Option.Option<string>;
  }
>()("@sortie/runner/Host") {}

export const layerHost: Layer.Layer<Host, Config.ConfigError> = Layer.effect(
  Host,
  Effect.gen(function* () {
    const entries = yield* Effect.forEach(INHERITED_VARIABLES, (name) =>
      Config.String(name).pipe(
        Config.option,
        Config.map((value): ReadonlyArray<readonly [string, string]> =>
          Option.match(value, { onNone: () => [], onSome: (text) => [[name, text]] }),
        ),
      ),
    );
    return Host.of({
      env: Object.fromEntries(entries.flat()),
      pluginsDir: AGENT_PLUGINS_DIR,
      claudeConfigDir: CLAUDE_CONFIG_DIR,
      claudeExecutable: yield* Config.String("CLAUDE_CODE_EXECUTABLE").pipe(Config.option),
    });
  }),
);
