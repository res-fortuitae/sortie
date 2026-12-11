/** What the runner takes from the machine it runs on. */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { AGENT_PLUGINS_DIR, AGENT_SCRATCH_ROOT, CLAUDE_CONFIG_DIR } from "./Sandbox.ts";

/** The only variables a child process may inherit. */
const INHERITED_VARIABLES = ["PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"] as const;

export class Host extends Context.Service<
  Host,
  {
    /** Allowlisted base environment of child processes. */
    readonly env: Readonly<Record<string, string>>;
    readonly pluginsDir: string;
    readonly claudeConfigDir: string;
    /** Only used by agents explicitly configured with Boat authentication. */
    readonly boatOAuthToken?: Redacted.Redacted<string> | undefined;
    /** Overrides the `claude` binary bundled with the SDK. */
    readonly claudeExecutable: Option.Option<string>;
    /**
     * Where each session's writable scratch directory (tool caches, TMPDIR) is created. The agent's Bash sandbox
     * lists it as a write root (`agentSandbox` in `ClaudeOptions.ts`).
     */
    readonly scratchRoot?: string;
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
      boatOAuthToken: Option.getOrUndefined(yield* Config.Redacted("CLAUDE_CODE_OAUTH_TOKEN").pipe(Config.option)),
      claudeExecutable: yield* Config.String("CLAUDE_CODE_EXECUTABLE").pipe(Config.option),
      scratchRoot: AGENT_SCRATCH_ROOT,
    });
  }),
);
