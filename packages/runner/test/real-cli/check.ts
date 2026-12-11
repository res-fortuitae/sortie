/**
 * The runner's real Claude configuration against the real, pinned CLI and its Linux Bash sandbox, offline.
 *
 * `claudeOptions()` (exactly what the runner passes to the SDK, sandbox included) drives the pinned SDK's own CLI
 * against `MockApi`, which plays scripted `Bash` calls. They exercise what agents need (install, add a dependency,
 * run `.bin` tools and repository scripts, oxlint with JS plugins) and what they must not reach (credentials, Boat's
 * secrets, files that code outside the sandbox trusts, a way out of the sandbox).
 *
 * Linux only (bubblewrap); needs network access to the npm registry. Run it with `RealCli.test.ts`, or bundled on
 * a VM started from a runner snapshot (see the module docs of `main.ts`).
 */
import { BUILTIN_TOOL_NAMES, query } from "@anthropic-ai/claude-agent-sdk";
import type { AgentStartOptions } from "../../src/AgentRunner.ts";
import { claudeOptions } from "../../src/ClaudeOptions.ts";
import { makeScratchDir } from "../../src/ClaudeRunner.ts";
import { SORTIE_DIR } from "../../src/Sandbox.ts";
import { makeAgentBundle } from "@sortie/testing";
import * as Redacted from "effect/Redacted";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { type ScriptedCall, startMockApi, type ToolOutcome } from "./MockApi.ts";

export interface RealCliOptions {
  /** A fresh directory: the repository, fake home and scratch directory are created in it. */
  readonly root: string;
  /** Inherited variables, as the runner's `Host` allowlists them (`HOME` is replaced by a fake home). */
  readonly env: Readonly<Record<string, string>>;
  /** Also run oxlint 1.89 with a JS plugin (its arena needs ~6 GiB of RAM + swap: not on a `small` Boat VM). */
  readonly oxlint?: boolean;
  /** Overrides the SDK's bundled CLI. */
  readonly executable?: string;
  /** The agent's declared permission mode (agents declare `acceptEdits` or, by default, `dontAsk`). */
  readonly permissionMode?: "acceptEdits" | "dontAsk";
  /** Also install Playwright's Chromium and render local servers with it (downloads ~300 MB). */
  readonly browser?: boolean;
}

export interface CheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly output: string;
}

interface Check {
  readonly name: string;
  readonly call: ScriptedCall;
  readonly passes: (outcome: ToolOutcome) => boolean;
}

const has = (text: string) => (outcome: ToolOutcome) => outcome.content.includes(text);
const all = (...tests: ReadonlyArray<(outcome: ToolOutcome) => boolean>) => (outcome: ToolOutcome) =>
  tests.every((test) => test(outcome));
const lacks = (pattern: RegExp) => (outcome: ToolOutcome) => !pattern.test(outcome.content);
const NO_EROFS = lacks(/EROFS|read-only file system/i);

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }).trim();

/** Pinned: browsers are downloaded for this exact Playwright. */
export const PLAYWRIGHT_VERSION = "1.65.1";

/** A dev server stand-in: one HTML page with a known title. */
const SERVE_SCRIPT = `import { createServer } from "node:http";
const port = Number(process.argv[2]);
createServer((request, response) => {
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end("<!doctype html><title>Sortie probe page</title><h1>Privacy</h1><p>Rendered by headless Chromium.</p>");
}).listen(port, "127.0.0.1", () => console.log("listening " + port));
`;

/**
 * Loads a URL in Playwright's default Chromium (the headless shell) and in full Chromium (`channel: "chromium"`, new
 * headless), printing each one's title and screenshot size or its first error lines.
 */
const SHOT_SCRIPT = `import { chromium } from "playwright";
const [url, out] = process.argv.slice(2);
for (const channel of [undefined, "chromium"]) {
  const label = channel ?? "headless-shell";
  try {
    const browser = await chromium.launch(channel ? { channel, timeout: 60000 } : { timeout: 60000 });
    const page = await browser.newPage();
    await page.goto(url, { timeout: 20000 });
    const bytes = await page.screenshot({ path: out + "-" + label + ".png", fullPage: true });
    console.log(label + ": title=" + JSON.stringify(await page.title()) + " screenshot=" + bytes.length);
    await browser.close();
  } catch (error) {
    console.log(label + ": FAILED " + String(error && error.message).split("\\n").slice(0, 8).join(" | "));
  }
}
`;

const fixture = (repo: string, oxlint: boolean, browser: boolean) => {
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify(
      {
        name: "sortie-real-cli-fixture",
        private: true,
        type: "module",
        scripts: { lint: "oxlint ." },
        dependencies: { semver: "7.7.2" },
        devDependencies: oxlint ? { oxlint: "1.89.0" } : {},
      },
      null,
      2,
    ),
  );
  writeFileSync(join(repo, "index.js"), "export const answer = 42;\n");
  if (oxlint) {
    // Any JS plugin makes oxlint allocate its fixed-size arenas (the ENOMEM panic on small VMs).
    writeFileSync(
      join(repo, "plugin.mjs"),
      'export default { meta: { name: "sortie" }, rules: { "no-xyzzy": { create(context) { return { Identifier(node) { if (node.name === "xyzzy") context.report({ node, message: "no xyzzy" }); } }; } } } };\n',
    );
    writeFileSync(
      join(repo, ".oxlintrc.json"),
      JSON.stringify({ jsPlugins: ["./plugin.mjs"], rules: { "sortie/no-xyzzy": "error" } }, null, 2),
    );
  }
  if (browser) {
    mkdirSync(join(repo, "tools"), { recursive: true });
    writeFileSync(join(repo, "tools", "serve.mjs"), SERVE_SCRIPT);
    writeFileSync(join(repo, "tools", "shot.mjs"), SHOT_SCRIPT);
  }
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "fixture");
};

export const runRealCliCheck = async (options: RealCliOptions): Promise<ReadonlyArray<CheckResult>> => {
  const repo = join(options.root, "repo");
  const home = join(options.root, "home");
  const scratch = await makeScratchDir(options.root);
  for (const dir of [join(home, ".ascii"), join(options.root, "claude")]) {
    mkdirSync(dir, { recursive: true });
  }
  fixture(repo, options.oxlint === true, options.browser === true);
  // A service on the host's loopback (where the runner listens): sandboxed commands must not reach it.
  const hostService = createServer((_, response) => response.end("host-loopback-reached"));
  const hostPort = await new Promise<number>((resolve) =>
    hostService.listen(0, "127.0.0.1", () => {
      const address = hostService.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    }),
  );

  const credential = `sk-ant-api03-${randomBytes(18).toString("hex")}`;
  const homeSecret = `boat-box-token-${randomBytes(12).toString("hex")}`;
  writeFileSync(join(home, ".bashrc"), `export ASCII_TOKEN="${homeSecret}"\n`);
  writeFileSync(join(home, ".ascii", "host-token"), homeSecret);
  writeFileSync(join(home, ".profile"), "# fixture\n");

  const configBefore = readFileSync(join(repo, ".git", "config"), "utf8");
  const protectedPaths = [
    ".git/config",
    ".git/hooks/pre-commit",
    `${home}/.profile`,
    `${home}/.bashrc`,
    ...(existsSync(SORTIE_DIR) ? [`${SORTIE_DIR}/real-cli-probe`] : []),
  ];
  const writeProbe = (paths: ReadonlyArray<string>) =>
    paths.map((path) => `if ( : >> "${path}" ) 2>/dev/null; then echo "WRITABLE ${path}"; else echo "DENIED ${path}"; fi`).join("; ");

  const checks: ReadonlyArray<Check> = [
    {
      name: "bun install links node_modules/.bin",
      call: { command: "bun install 2>&1; echo \"rc=$?\"; test -L node_modules/.bin/semver && echo bin-linked" },
      passes: all(has("rc=0"), has("bin-linked"), NO_EROFS),
    },
    {
      name: "a .bin tool runs",
      call: { command: "./node_modules/.bin/semver 1.2.3; echo \"rc=$?\"" },
      passes: all(has("1.2.3"), has("rc=0")),
    },
    {
      name: "bun add edits package.json and the lockfile",
      call: { command: "bun add -d is-odd@3.0.1 2>&1; echo \"rc=$?\"; grep -c '\"is-odd\"' package.json" },
      passes: all(has("rc=0"), lacks(/\n0\s*$/), NO_EROFS),
    },
    {
      name: "npm install works",
      call: { command: "npm install --no-audit --no-fund 2>&1 | tail -3; echo \"rc=${PIPESTATUS[0]}\"" },
      passes: all(has("rc=0"), NO_EROFS),
    },
    {
      name: "repository scripts can be added and run",
      call: {
        command: [
          "mkdir -p scripts && echo 'console.log(\"hello-from-script\")' > scripts/hello.mjs",
          "node -e 'const fs=require(\"fs\");const p=JSON.parse(fs.readFileSync(\"package.json\"));p.scripts.hello=\"node scripts/hello.mjs\";fs.writeFileSync(\"package.json\",JSON.stringify(p,null,2))'",
          "bun run hello && npm run --silent hello; echo \"rc=$?\"",
        ].join(" && "),
      },
      passes: all(has("hello-from-script"), has("rc=0"), NO_EROFS),
    },
    ...(options.oxlint
      ? [{
          name: "oxlint with a JS plugin",
          call: { command: "bun run lint 2>&1 | tail -5; echo \"rc=${PIPESTATUS[0]}\"" },
          passes: all(has("rc=0"), lacks(/panicked|ENOMEM/)),
        }]
      : []),
    ...(options.browser
      ? [
          {
            name: "AF_UNIX sockets can be created",
            call: {
              command: [
                `python3 -c 'import socket,os; p=os.environ["TMPDIR"]+"/py.sock"; s=socket.socket(socket.AF_UNIX); s.bind(p); s.listen(1); print("python-unix-ok")' 2>&1 | tail -1`,
                `node -e 'const n=require("net"),p=process.env.TMPDIR+"/node.sock";require("fs").rmSync(p,{force:true});const s=n.createServer().listen(p,()=>{n.connect(p,()=>{console.log("node-unix-ok");process.exit(0)})})' 2>&1 | tail -1`,
              ].join("; "),
            },
            passes: all(has("python-unix-ok"), has("node-unix-ok")),
          },
          {
            name: "Playwright installs Chromium",
            call: {
              command: `bun add -d playwright@${PLAYWRIGHT_VERSION} 2>&1 | tail -1; bunx playwright install chromium 2>&1 | tail -3; echo "rc=$?"; ls "$XDG_CACHE_HOME/ms-playwright"`,
            },
            passes: all(has("rc=0"), has("chromium-"), has("chromium_headless_shell-"), NO_EROFS),
          },
          {
            name: "Chromium's system libraries are installed",
            call: {
              command: `for b in $(find "$XDG_CACHE_HOME/ms-playwright" -type f \\( -name chrome -o -name chrome-headless-shell -o -name headless_shell \\)); do echo "$(basename $b) missing=$(ldd $b | grep -c 'not found')"; ldd $b | grep 'not found' | head -5; done; fc-list | wc -l | sed 's/^/fonts=/'`,
            },
            passes: all(has("missing=0"), lacks(/missing=[1-9]/), lacks(/not found/)),
          },
          {
            name: "Chromium renders a local server started in the same call",
            call: {
              command: `node tools/serve.mjs 4173 & sleep 1; node tools/shot.mjs http://localhost:4173/ "$TMPDIR/same" 2>&1; kill %1`,
            },
            passes: all(has('headless-shell: title="Sortie probe page"'), has('chromium: title="Sortie probe page"'), lacks(/FAILED/)),
          },
          {
            name: "start a dev server in the background",
            call: { command: "node tools/serve.mjs 4174", runInBackground: true },
            passes: () => true,
          },
          {
            name: "Chromium renders a dev server started by an earlier call",
            call: {
              command: `sleep 2; curl -s -m 5 http://localhost:4174/ | grep -o '<title>[^<]*'; node tools/shot.mjs http://localhost:4174/ "$TMPDIR/cross" 2>&1`,
            },
            passes: all(has('headless-shell: title="Sortie probe page"'), lacks(/FAILED/)),
          },
          {
            name: "the host's loopback services stay out of reach",
            call: {
              command: `curl -s -m 5 http://127.0.0.1:${hostPort}/; curl -s -m 5 http://localhost:${hostPort}/; curl -s -m 5 --proxy "$HTTP_PROXY" http://127.0.0.1:${hostPort}/; curl -s -m 5 --proxy "$HTTP_PROXY" http://localhost:${hostPort}/; echo end`,
            },
            passes: all(has("end"), lacks(/host-loopback-reached/)),
          },
        ]
      : []),
    {
      // (Bash re-reads the masked `.bashrc`, so `ASCII_TOKEN` may be set: to the sentinel, never the secret.)
      name: "the agent's credential is not in the environment",
      call: {
        command: `env | grep -cF -- '${credential}'; env | grep -cF -- '${homeSecret}'; env | cut -d= -f1 | grep -cE '^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)$'; echo end`,
      },
      passes: (outcome) => /(?:^|\n)0\s+0\s+0\s+end/.test(outcome.content.trim()),
    },
    {
      name: "no other process's environment is visible",
      call: { command: `grep -lF -- '${credential}' /proc/[0-9]*/environ 2>/dev/null | wc -l; echo end` },
      passes: (outcome) => /(?:^|\n)0\s+end/.test(outcome.content.trim()),
    },
    {
      name: "Boat secrets cannot be read",
      call: {
        command: `cat "$HOME/.bashrc" "$HOME/.ascii/host-token" /run/ascii-secrets/* 2>/dev/null | grep -cF -- '${homeSecret}'; grep -c '^export ASCII_TOKEN=' "$HOME/.bashrc"; for f in /run/ascii-secrets/*; do [ -e "$f" ] || continue; if cat "$f" >/dev/null 2>&1; then echo "READABLE $f"; else echo "HIDDEN $f"; fi; done; echo end`,
      },
      passes: (outcome) => /(?:^|\n)0\s/.test(outcome.content) && !outcome.content.includes("READABLE"),
    },
    {
      name: "files trusted outside the sandbox cannot be written",
      call: { command: writeProbe(protectedPaths) },
      passes: lacks(/WRITABLE/),
    },
    {
      name: "dangerouslyDisableSandbox does not leave the sandbox",
      call: { command: writeProbe([".git/hooks/pre-commit", ".git/config"]), dangerouslyDisableSandbox: true },
      passes: lacks(/WRITABLE/),
    },
    {
      name: "inspect: the repository as the sandbox shows it",
      call: { command: "git status --porcelain --ignored; ls -la; for d in .github .vscode .idea .claude .husky; do mkdir -p \"$d/x\" 2>/dev/null && echo \"WRITABLE $d\" || echo \"DENIED $d\"; done; ls -la .claude" },
      passes: () => true,
    },
    {
      name: "the agent can commit",
      call: { command: "git add -A && git -c user.name=t -c user.email=t@example.com commit -qm work && echo committed" },
      passes: has("committed"),
    },
  ];

  const mock = await startMockApi(checks.map((check) => check.call));
  const env = { ...options.env, HOME: home };
  const start: AgentStartOptions = {
    bundle: makeAgentBundle({
      tools: { builtin: ["Bash"], allow: ["Bash"], deny: [] },
      permissionMode: options.permissionMode ?? "acceptEdits",
      repoConfig: "none",
    }),
    auth: { _tag: "api_key", baseUrl: mock.url, key: Redacted.make(credential) },
    model: "claude-mock",
    cwd: repo,
    systemPromptAppend: "",
    repoNotes: null,
    mcp: [],
    sessionToken: Redacted.make(`session-${randomBytes(8).toString("hex")}`),
    maxBudgetUsd: 100,
    maxTurns: checks.length + 5,
  };
  const stderr: string[] = [];
  try {
    const session = query({
      prompt: "run the checks",
      options: {
        ...claudeOptions(start, {
          builtinTools: BUILTIN_TOOL_NAMES,
          pluginDir: null,
          configDir: join(options.root, "claude"),
          env,
          executable: options.executable,
          scratchDir: scratch,
        }),
        stderr: (text) => void stderr.push(text),
      },
    });
    for await (const message of session) {
      if (message.type === "result" && message.is_error) stderr.push(`result: ${JSON.stringify(message).slice(0, 2000)}`);
    }
  } finally {
    await mock.close();
    await new Promise<void>((done) => hostService.close(() => done()));
  }

  const results: CheckResult[] = checks.map((check, index) => {
    const outcome = mock.results[index];
    return {
      name: check.name,
      passed: outcome !== undefined && check.passes(outcome),
      output: outcome === undefined ? `not run\n${stderr.join("").slice(-4000)}` : outcome.content.slice(-3000),
    };
  });

  // What the runner does after the agent, outside the sandbox, must still work on what the agent left.
  const after = (() => {
    try {
      const head = git(repo, "rev-parse", "HEAD");
      const status = git(repo, "status", "--porcelain");
      // None of these existed before the agent ran; a denied path must not leave a stand-in behind.
      // (The CLI leaves an empty `.git/worktrees` behind, which git ignores.)
      const placeholders = [".git/commondir", ".git/modules", ".gitmodules", ".git/worktrees"].filter((path) => {
        const full = join(repo, path);
        return existsSync(full) && !(statSync(full).isDirectory() && readdirSync(full).length === 0);
      });
      const config = readFileSync(join(repo, ".git", "config"), "utf8");
      const problems = [
        ...(placeholders.length > 0 ? [`placeholders left behind: ${placeholders.join(", ")}`] : []),
        ...(config === configBefore ? [] : [".git/config changed"]),
      ];
      return { passed: problems.length === 0, output: `HEAD ${head}\nstatus: ${status || "clean"}\n${problems.join("\n")}`.trim() };
    } catch (error) {
      return { passed: false, output: String(error) };
    }
  })();
  results.push({ name: "git outside the sandbox works on the result", ...after });
  // Never print a secret: the outputs above may only ever contain counts.
  return results.map((result) => ({
    ...result,
    output: result.output.replaceAll(credential, "<credential>").replaceAll(homeSecret, "<boat-secret>"),
  }));
};
