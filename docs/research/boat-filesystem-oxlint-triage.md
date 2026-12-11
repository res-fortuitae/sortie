# Agent EROFS and oxlint panic triage

Verified 2026-12-08 on disposable Boat probes started from the production snapshot `sortie-samplerunner-prod-ujxqmllpgbp2l2mr`. The probes ran the snapshot's own pinned Claude Agent SDK `0.3.326` (CLI `2.1.326`, linux-x64), Bun `1.4.5` and Node `v24.22.1`. They used `res-fortuitae/turborepo-remote-cache-api` at `9055402f9c4e9e9ec02631a51f75ba1e6e641975`. No live session, snapshot, deployment, Slack or Linear state was changed. Both probes (`bx_4h9ybxkw` small, `bx_he8nmcna` default) were deleted afterwards. OCI logs were not read. The failing-session output comes from the task brief.

## Summary

These are two separate bugs. Neither one is caused by Boat's filesystem.

| Symptom | Confirmed root cause | Layer |
| - | - | - |
| `EROFS: failed to link binaries of dependency …`, empty `node_modules/.bin` | Sortie sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`. On Linux this forces every Bash command into the CLI's bubblewrap sandbox. The scrub profile write-denies `<cwd>/node_modules/.bin` (plus `package.json`, `bunfig.toml`, `scripts/`, `~/.local/bin` and PATH directories) by bind-mounting it read-only. Bun's `symlink()` into `.bin` then fails with `EROFS`. | Claude CLI sandbox, triggered by Sortie configuration |
| `oxlint` panic at `crates/oxc_allocator/src/pool/fixed_size.rs:112:67` | The repo's oxlint config uses `jsPlugins`. That path reserves one ~4 GiB arena per thread via a single `mmap` of 6 GiB. The `small` Boat VM has 4 GB RAM + 2 GB swap with `vm.overcommit_memory=0`, so the kernel refuses that one mapping with `ENOMEM`, and oxlint `unwrap()`s the error. | VM size / kernel overcommit policy (Sortie chooses `small`), with an upstream oxc bug |

## Reproduction harness: the real CLI and sandbox, without credentials

The harness has two parts:

- `mock.mjs`: a 60-line local Anthropic Messages API mock on `127.0.0.1`. It answers with scripted `Bash` `tool_use` blocks and logs each `tool_result`.
- `drive.mjs`: starts the snapshot's SDK (`/home/user/.sortie/app/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`) the way the runner does. It uses `cwd` = workdir, `tools`/`allowedTools` = `["Bash"]`, `settingSources: []` and `permissionPrompts: "none"`. Its environment is Sortie's allowlisted base, plus [`scratchEnv`](../../packages/runner/src/ClaudeOptions.ts), plus the runner's fixed variables ([ClaudeOptions.ts:76-88](../../packages/runner/src/ClaudeOptions.ts)), plus `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`. The only variable that changes between runs is `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`.

The scripts lived in the session scratchpad. The essential steps:

```sh
boat new --from sortie-samplerunner-prod-ujxqmllpgbp2l2mr --no-env --type small --name <probe>
W=/home/user/workspace/res-fortuitae-turborepo-remote-cache-api   # workdirOf() for a non-default repo
git clone -q --no-tags https://github.com/res-fortuitae/turborepo-remote-cache-api.git $W
git -C $W fetch -q origin agent/rz1m7sgaefam && git -C $W checkout -q 9055402f
node mock.mjs cmds.json results.log 18080 &
cd $W && node drive.mjs $PWD /tmp/<scratch> 18080 debug.log        # SCRUB=1, as deployed
cd $W && PROBE_SCRUB=0 node drive.mjs $PWD /tmp/<scratch2> 18083 debug0.log   # control
```

`boat exec` has a 30 s default timeout, which kills background children. Use `--timeout 590`.

## EROFS: evidence

### Results

1. **Outside the CLI sandbox, the same VM, the same scratch env:** `bun install` → `665 packages installed`. All `.bin` links are present: `alchemy oxfmt oxlint tsc tsserver turbo`.
2. **Real CLI, scrub on (deployed config):** the exact production symptom.
   ```
   EROFS: failed to link binaries of dependency alchemy@2.0.0-beta.84 for package: turborepo-remote-cache-api@
   … oxfmt@0.74.0, oxlint@1.89.0, turbo@2.11.10, typescript@7.0.2, typescript@6.0.3
   665 packages installed [21.59s]
   Failed to install 1 package            rc=1
   ```
   `strace -f -e status=failed`, run inside the sandboxed Bash, shows the failing syscall:
   ```
   symlink("../oxlint/bin/oxlint", "<W>/node_modules/.bin/oxlint") = -1 EROFS (Read-only file system)
   ```
   The sandbox's `/proc/self/mountinfo` shows the denied path:
   ```
   1008 977 253:1 <W> <W> rw,nosuid,nodev,noatime - ext4 /dev/vda1        # workspace bound rw
   1075 1008 253:1 <W>/node_modules/.bin <W>/node_modules/.bin ro,…       # denyWrite placeholder
   1077 1008 253:1 <W>/scripts <W>/scripts ro,…
   1080 977 253:1 /home/user/.local/bin … ro,…
   1085 977 253:1 /home/user/.nvm/versions/node/v24.22.1/bin … ro,…
   ```
   The CLI created `node_modules/.bin` as an empty placeholder before the first command. It is owned by `user` with mode `drwxr-xr-x`. The error is `EROFS`, not `EACCES`, so ownership and permissions are not the cause. `rm -rf node_modules` inside the sandbox fails with `Device or resource busy` because `.bin` is a mount point. The empty `.bin` directory stays behind on the host.
3. **Write matrix inside the scrub sandbox:**

   | Path | Result |
   | - | - |
   | `$HOME/x` | OK |
   | workspace file | OK |
   | `bun.lock` | OK |
   | `$TMPDIR` | OK |
   | `~/.nvm/versions/node/x` | OK |
   | `<W>/package.json` | `EROFS` |
   | `<W>/bunfig.toml` | `EROFS` |
   | `<W>/scripts/x` | `EROFS` |
   | `~/.local/bin/x` | `EROFS` |
   | `/usr/local/x` | `EROFS` |
   | `mkdir node_modules/.bin/x` | `EROFS` |

   `/proc/self/status` shows `CapEff 0`, `NoNewPrivs 1` and `Seccomp 0`.
4. **Control, scrub off:** zero `ro` mounts, and every write above succeeds. `bun install` → `rc=0`, and all six `.bin` links are created. Only the scrub variable differed, so this falsifies every explanation other than the scrub sandbox.
5. **Pre-installed dependencies, scrub on:** `bun install --frozen-lockfile` ran first outside the CLI, with an allowlisted env. The later sandboxed results:
   - `bun install` → `Checked 711 installs … (no changes)` with `rc=0`.
   - `./node_modules/.bin/oxfmt --version` → `0.74.0`.
   - `tsc --version` → `7.0.2`.
   - `bunx turbo --version` → `2.11.10`.

   The read-only `.bin` mount covers the pre-existing links, and they still work. `bun add -d is-odd@3.0.1` still fails: `EROFS … could not open "<W>/package.json"`.

### Source: why the scrub sandboxes Bash

- Sortie sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1"` ([ClaudeOptions.ts:80](../../packages/runner/src/ClaudeOptions.ts)) and passes no `sandbox` option. The deployed `runner.mjs` contains no `sandbox:` block.
- Official docs say that a Linux session with the scrub set runs every command sandboxed. They also say the scrub ignores `filesystem.disabled` from every source, including managed settings. [Sandboxing: strict mode][cc-sandbox] [Which settings can disable it][cc-sandbox] The docs add that on Linux the scrub runs Bash in an isolated PID namespace. [Env vars: scrub][cc-env]
- The documented "Protected paths" list ([sandboxing][cc-sandbox]) does **not** include `node_modules/.bin`, `package.json`, `bunfig.toml` or `scripts`. Those entries come from the pinned CLI binary itself (`claude-agent-sdk-*/claude`, header `Version: 2.1.326`). The scrub profile builder there (minified `l_i`) returns:
  - `allowWrite: ["/home","/root","/tmp","/var","/opt","/run","/mnt"]`.
  - a `denyWrite` list. For the cwd `r` it contains `package.json`, `bunfig.toml`, `.npmrc`, `.yarnrc*`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `node_modules/.bin`, `scripts`, `.claude`, `.github`, `.git/{hooks,config,…}` and `.env*`. For home `n` it contains shell rc files, `.local/bin`, `.config/gh`, `.ssh`, `.npmrc` and `.netrc`. It also contains every `PATH` entry under `/home|/root|/tmp|/var|/opt|/run|/mnt`.

  This looks designed to stop a sandboxed command from planting executables that a later privileged step would run, as in claude-code-action workflows. That is an inference from the code, not a documented statement.
- In Sortie's runner, nothing privileged runs repository code after the agent. It commits with `--no-verify` and `core.hooksPath=/dev/null` ([Workspace.ts:124, 346, 366](../../packages/runner/src/Workspace.ts)). So the `.bin`, `package.json` and `scripts` denies cost Sortie functionality and protect little for it. The `.git/hooks` and `.git/config` denies are still worth keeping.

### Sortie assumptions that are wrong

[Sandbox.ts:48-53](../../packages/runner/src/Sandbox.ts) and [Host.ts:24-27](../../packages/runner/src/Host.ts) say the sandbox mounts `/` read-only, binds only `/tmp`, and leaves `$HOME` read-only. The observed sandbox is different:

- `/home`, `/root`, `/tmp`, `/var`, `/opt`, `/run` and `/mnt` are bound read-write, minus the deny list.
- `/usr` and `/etc` are read-only.
- The CLI also rewrites `TMPDIR` to `$TMPDIR/claude-1000`.

`ISOLATION_CHECK` ([Sandbox.ts:62-68](../../packages/runner/src/Sandbox.ts)) is only a capability probe, not the real argv. The scratch-cache change was still correct, but caches were never the failing write.

### Boat filesystem facts, which did not cause this

- On the host, `/home/user` is a Boat FUSE mount (`ascii-lazyfs`) over the ext4 disk. `/usr` is FUSE (`ascii-lazyfs-sys`), and `/` is ext4 `rw`.
- Inside the CLI sandbox, `/home/user` appears as the underlying ext4 bind (`253:1 /home/user`), not the FUSE mount.
- Boat documents that `/home/user` content downloads lazily after `ready`, and that a read waits for its file. [Boat readiness][boat-ready] [What a snapshot saves][boat-saved]
- **Unknown:** I did not test whether a sandboxed read of a not-yet-downloaded file bypasses that wait. The probe had already settled. This is a separate, unverified risk.

### Why fresh-session retries did not repair it

Every fresh session starts from the same snapshot, with the same CLI `2.1.326`, the same `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` and `cwd` = the repo root. The CLI derives the same deny mounts each time. A fresh clone has no `node_modules/.bin`, so the CLI creates an empty read-only placeholder and Bun's first link fails. Nothing in this depends on cache, branch or VM state, so a retry, a fresh VM, or clearing the scratch caches cannot change it. oxlint is just as deterministic: a fresh `small` VM has the same RAM, swap and overcommit policy.

### Hypotheses ranked and falsified

| # | Hypothesis | Prediction | Result |
| - | - | - | - |
| 1 | The scrub sandbox write-denies `<cwd>/node_modules/.bin` | Scrub off → links succeed; mountinfo shows a `ro` bind on `.bin` | **Confirmed**: `ro` mount 1075, `symlink` EROFS; control works |
| 2 | Boat VM or FUSE filesystem is read-only | The install fails outside the sandbox too | **Falsified**: it succeeds outside on the same VM |
| 3 | Sortie's assumed mounts (`$HOME` read-only, only `/tmp` writable) | Writes to `$HOME` fail in the sandbox | **Falsified**: `$HOME` is writable; `.bin` is targeted specifically |
| 4 | Bun cache or hardlink across filesystems (`BUN_INSTALL_CACHE_DIR` in `/tmp`) | The failing syscall is `link` or `clone`; scrub-off fails too | **Falsified**: the failing call is `symlink` into `.bin`; scrub-off works |
| 5 | Ownership or mode problem | `EACCES` | **Falsified**: the error is `EROFS`; the directory is owned by `user` |

## oxlint: evidence

- **Outside any sandbox,** `oxlint .` panics at `fixed_size.rs:112:67`, and so does `oxlint --threads 1 .`.
- **strace** shows the failing mapping three times:
  ```
  mmap(NULL, 6442455040, PROT_READ|PROT_WRITE, MAP_PRIVATE|MAP_ANONYMOUS, -1, 0) = -1 ENOMEM
  ```
- **VM memory:** `MemTotal 4010020 kB` + `SwapTotal 2097148 kB` = 6.25 GB, which is less than the 6.44 GB requested. `overcommit_memory=0` (heuristic mode) refuses obvious overcommits. [Kernel overcommit accounting][kernel-overcommit]
- **Source at `oxlint_v1.89.0`:**
  - [pool/fixed_size.rs:112][oxc-pool] unwraps `FixedSizeAllocator::try_new` once per thread.
  - On Unix, [arena/fixed_size/unix.rs][oxc-unix] allocates `BLOCK_SIZE + 2 GiB` (~4 GiB) with 2 GiB alignment through the System allocator. That becomes a single ~6 GiB `mmap`.
  - The pool is only used for JS plugins.
  - This repo's `oxlint.config.mts` resolves to `packages/config/oxlint.ts`, which sets `jsPlugins`.
- **Upstream:** the same panic, from a ~5 GB `ubuntu-slim` runner, is open as [oxc#20331][oxc-20331]. It is related to [oxc#22966][oxc-22966]. The Windows code path degrades gracefully. The Linux path assumes overcommit and panics instead.
- **Falsifications:**
  - Small VM, `sudo sysctl vm.overcommit_memory=1` → `Found 3459 warnings and 0 errors … using 2 threads`, `rc=0`.
  - The same setting inside the real scrub sandbox → `oxlint .` `rc=0` and `bun run lint` `rc=0`.
  - Sandboxed commands cannot change the sysctl: writing `/proc/sys/vm/overcommit_memory` → `Permission denied`.
  - `default` VM (8 GB RAM, overcommit 0, untouched) → `rc=0` with 4 threads, and again with 1 thread.
- **Hypotheses:**

  | Hypothesis | Result |
  | - | - |
  | Sandbox, seccomp or syscall restriction | **Falsified**: it panics outside the sandbox, and `Seccomp 0` inside |
  | Thread count | **Falsified**: one arena alone needs 6 GiB |
  | Binary or architecture incompatibility | **Falsified**: the same x86_64 glibc binary works with overcommit 1 or more RAM |
  | `ulimit -v` | **Falsified**: unlimited |

  cgroup `memory.max` was not inspected, but it cannot explain an `mmap` refusal that the sysctl flips. `oxfmt` is unaffected: `node node_modules/oxfmt/bin/oxfmt` works.

## Fixes, in priority order

Allowlist changes are not a remaining fix: the failures reproduce with bare `Bash` allowed.

1. **Sortie: install dependencies before the agent starts, outside the CLI sandbox.** *Verified in the probe.*
   - Add a lockfile-aware bootstrap, for example `bun install --frozen-lockfile` when `bun.lock` exists. Put it in the runner or in the sample environment's `setupCommands`. `monorepo-snapshot` already does this ([environment.ts:15](../../environments/monorepo-snapshot/environment.ts)). `setupCommands` runs in the session repo's workdir ([Session.ts:40-50](../../packages/runner/src/Session.ts)), so it also covers non-default repos.
   - Pre-created `.bin` links stay usable when mounted read-only.
   - **Security caveat:** `shell()` inherits the runner's whole environment (`extendEnv` defaults to `true`, [Processes.ts:73](../../packages/runner/src/Processes.ts)). Run the bootstrap with `extendEnv: false` and `host.env` + `scratchEnv`, because lifecycle scripts are repository-controlled and run unsandboxed.
   - **Limitation:** the agent still cannot add dependencies through Bash, because `package.json` is denied.
2. **Sortie: give the sample environment more memory, or allow overcommit.** *Both verified.*
   - Option (a), preferred: change `sampleEnvironment.sandboxType` from `"small"` to `"default"` ([environment.ts:9](../../environments/sample/environment.ts)). This doubles the hourly price ([Boat sizes][boat-sizes]).
   - Option (b): set `vm.overcommit_memory=1` in a root-run step before the agent, for example next to `ISOLATION_PREFLIGHT`, which already uses `sudo -n`. Whether an `/etc/sysctl.d` file survives Boat's snapshot resume is unknown; Boat says enabled systemd services start again on resume. Trade-off: a later OOM kill instead of an upfront `ENOMEM`.
   - Adding swap so that RAM + swap exceeds 6 GiB should also work, but was not tested.
3. **Sortie: correct the wrong mount documentation** in [Sandbox.ts:48-53](../../packages/runner/src/Sandbox.ts) and [Host.ts:24-27](../../packages/runner/src/Host.ts). Add the mock-API harness as a runner integration test that runs the real pinned CLI on Linux. The current tests cannot catch CLI-version sandbox changes.
4. **Sortie, alternative to 1, not verified:** drop the scrub and enable `sandbox` explicitly with:
   - `enabled: true`, `failIfUnavailable: true`, `allowUnsandboxedCommands: false`;
   - `credentials.envVars` `deny` entries for `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY`;
   - a workspace and scratch `allowWrite`.

   This keeps only the documented protected paths, so `bun add`, `.bin` and `scripts/` would work. The trade-off: the docs say `credentials` covers sandboxed Bash only, while the scrub also covers hooks and MCP servers, and recognizes credentials by name and value shape. [Protect credentials][cc-sandbox] This needs the same harness run before adoption.
5. **SDK / Anthropic:** report that scrub mode write-denies `<cwd>/node_modules/.bin`, `package.json`, `bunfig.toml` and `scripts/`. These entries are not in the published protected-path list and have no opt-out, which breaks `bun install`, `npm install` and `bun add` for any SDK host that sets the scrub.
6. **Upstream oxc:** track [oxc#20331][oxc-20331]. The ideal fix is for the Linux pool to fall back like Windows does, or to reserve memory with `MAP_NORESERVE`.
7. **Agent stopgap, no deploy:** invoke tools by path, for example `node node_modules/oxfmt/bin/oxfmt`. This does not help oxlint on `small`, and scripts that rely on `.bin` (`bun run lint`) still fail until fix 1 lands.

Boat is not the layer to change: there is no Boat bug. Its only contributions are the size choice and the default overcommit policy.

## Acceptance tests (original plan)

These were planned before the fix. Fix 4 was implemented instead of fix 1. The section below records what ran.

1. Against a fresh clone after the bootstrap: `test -L node_modules/.bin/oxlint`, then `bun install` gives `rc=0` with "no changes", then `bun run lint` gives `rc=0`.
2. `oxlint .` inside the sandbox gives `rc=0` with `jsPlugins` enabled, on the deployed size and sysctl.
3. A negative check that the security posture is kept: inside the sandbox, writes to `.git/hooks/x` and `.git/config` still return `EROFS`, and `env` shows no `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`.
4. A real end-to-end session on board feature `bd-35a99a53ff1b46f86a14a375742dfd7f`, against this repo and branch, with no `EROFS` lines and `bun run lint` passing.

## Fix and deployment (2026-12-08)

Fix 4 (explicit sandbox, scrub off) and fix 2a (`default` VM) were implemented and deployed. There is no install bootstrap: agents install inside the sandbox themselves.

### What changed

- **Explicit sandbox instead of the scrub.** `agentSandbox()` in [ClaudeOptions.ts](../../packages/runner/src/ClaudeOptions.ts) sets the following:
  - Every command runs sandboxed. There is no way out: `enabled` is on, `failIfUnavailable` is on, and `allowUnsandboxedCommands: false` makes the CLI ignore `dangerouslyDisableSandbox`.
  - Write roots: the repository, `$HOME`, the scratch directory and `/tmp`.
  - Write-denied: the runner and SDK (`~/.sortie`), the CLI config, shell startup files, `.git/config` and `.git/hooks`.
  - Read-denied: `/run/ascii-secrets` (Boat's secret env), `~/.ascii`, `~/.ascii-agent`, `~/.claude*`, `~/.ssh`, `~/.config/gh`, other CLI logins.
  - `~/.bashrc`, where Boat exports its box token, is *masked*, not hidden. Secret-named assignments are replaced by sentinels that are never injected anywhere (`injectHosts: []`). Hiding the file made bash print `Permission denied` on every command.
  - Credential env vars (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ASCII_TOKEN`) are unset for commands. Bash re-reads the masked `.bashrc`, so `ASCII_TOKEN` comes back holding only the sentinel. The live check below confirms its value is not the real token.
  - Commands still run in their own PID namespace with no capabilities (`CapEff 0`, `NoNewPrivs 1`).
- **Network.** The explicit sandbox routes egress through the CLI's proxy, which *asks* about each host. With `permissionPrompts: "none"` every ask was denied (`ProxyConnectFailed 403 … user denied`).
  - Now `permissionPrompts: "host"`, and `sandboxPermission` (`canUseTool`) answers asks.
  - It allows only `SandboxNetworkAccess` to public hosts. Loopback, link-local and metadata literals are denied.
  - Every other ask is denied, as before.
  - `dontAsk` denies network asks before they reach `canUseTool`, so the CLI receives `default` for `dontAsk` agents (`cliPermissionMode`). With every other ask denied, this is the same for tools. The scrub had already forced `default` on every agent.
  - The SDK logs a `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` warning because bare `Bash` in `allowedTools` bypasses the callback. That is expected.
- **CLI placeholders.** The CLI's built-in protection, in both modes, mounts `/dev/null` stand-ins in the sandbox for missing shell and editor config paths: `.bashrc`, `.zshrc`, `.mcp.json`, `.vscode`, `.idea`, and `.claude/{settings.json,agents,…}` once `.claude` exists. Inside the sandbox, `git add -A` failed on them (`can only add regular files`). This was also true in production before the change.
  - The agent's git now reads a session excludes file (`GIT_CONFIG_*` → `core.excludesFile` in `scratchEnv`).
  - The runner's own git, outside the sandbox, never sees the stand-ins and still commits everything.
  - The CLI leaves an empty `.git/worktrees` behind. Git ignores it.
- **Runner git hardening.** Without the scrub, the agent could plant `.git/commondir` and lend the checkout another repository's config, for example a `filter.*.clean` that the runner's `git add` would run outside the sandbox. The runner's git now sets `GIT_COMMON_DIR=<workdir>/.git` ([Workspace.ts](../../packages/runner/src/Workspace.ts)). The test was mutation-checked: it fails without the line.
- **Setup commands** now run with `extendEnv: false` and the allowlisted `host.env`, never the runner's own environment ([Session.ts](../../packages/runner/src/Session.ts)).
- **Sample environment** uses `sandboxType: "default"` (4 vCPU / 8 GB) ([environment.ts](../../environments/sample/environment.ts)). `docs` stays `small`.
- **Comments corrected** in [Sandbox.ts](../../packages/runner/src/Sandbox.ts) and [Host.ts](../../packages/runner/src/Host.ts).
- **Board wording.** An environment problem no longer says "Board is repairing it automatically … nothing is needed from you". It says Board is retrying on a fresh session (retry *n* of *max*) in an unchanged environment, and that a recurring problem waits for an operator. The hold reason says "came back after N retries on fresh sessions of the same environment" ([coordinator](../../packages/coordinator/src/index.ts)). Bounds and repair budgets are unchanged.

### Tests

- **Real-CLI harness:** [real-cli/check.ts](../../packages/runner/test/real-cli/check.ts) and [real-cli/MockApi.ts](../../packages/runner/test/real-cli/MockApi.ts).
  - It drives the pinned SDK and CLI with the runner's own `claudeOptions()` against an offline Messages API mock.
  - [RealCli.test.ts](../../packages/runner/test/RealCli.test.ts) runs it on Linux with `SORTIE_REAL_CLI=1`; add `SORTIE_REAL_CLI_OXLINT=1` to include oxlint.
  - [real-cli/main.ts](../../packages/runner/test/real-cli/main.ts) is the bundled form for a runner-snapshot VM.
  - It has 14 checks:
    - `bun install` with `.bin` links, running a `.bin` tool, `bun add`, `npm install`, and adding and running a `scripts/` script;
    - oxlint 1.89 with a JS plugin;
    - no credential in env, by value and by name;
    - no other process's `/proc/*/environ`;
    - Boat secrets unreadable (planted fake home);
    - protected writes denied, also with `dangerouslyDisableSandbox`;
    - the agent can `git add -A` and commit;
    - the runner's git still works afterwards, with no leftover stand-ins.
  - Result on a `default` VM from the production snapshot (`--no-env`): **14/14 pass** in both `acceptEdits` and `dontAsk`.
- **Unit tests:** sandbox settings, `sandboxPermission`, `cliPermissionMode`, the env without the scrub ([Claude.test.ts](../../packages/runner/test/Claude.test.ts)), the setup env ([Session.test.ts](../../packages/runner/test/Session.test.ts)), the planted `commondir` ([Workspace.test.ts](../../packages/runner/test/Workspace.test.ts)), and the retry wording ([workflow.test.ts](../../packages/coordinator/test/workflow.test.ts)).
- **Suites** (`bun --no-env-file`):
  - `tsc -b` is clean.
  - `packages/runner packages/coordinator environments agents apps/control-plane`: 478 pass, 2 skip, 0 fail.
  - The whole repository: 1305 pass, 133 skip, 1 fail. The failure is `test/agent-isolation.test.ts`, which exceeds bun's default 5 s timeout (about 12 s). It passes with `--timeout 60000` and does not touch this change.

### Deployed

| What | Before | After |
| - | - | - |
| Runner snapshots `sortie-samplerunner-prod-ujxqmllpgbp2l2mr`, `sortie-docsrunner-prod-itrfcl4n5biq47wk` | runner.mjs `eaabdb9c44104c8a8eba18541715f14fee2a9c16458cc1672109e973d33172d9` | `f5b30ce311cd3d87aad145a1ffbde1582f577ee1ff1726df5a7aaf776d3b23ad` |
| Worker `sortie-controlplane-prod` | `PREVIOUS_VERSION_ID` | `CURRENT_VERSION_ID` (deployment `DEPLOYMENT_ID`) |
| Board (OCI) | `packages/coordinator/src/index.ts` | the retry wording; `/healthz` ready, no missing agents, 0 failed deliveries |

- **Runner snapshots:**
  - Builders came from the production names in `sortie-build` and were deleted afterwards. An intermediate rollout (`1b85cd79…`, without the `dontAsk` mapping) was live for about 10 minutes.
  - Normalized diffs confirmed that the bundle differs from the live one only by this change.
- **Worker:** the only code difference from the live version is `sandboxType` `small` → `default`. It went out with the env-free helper, using strict binding inheritance.
- **Board:** only that file differed from `/opt/sortie-board/releases/bootstrap`, so only that file was replaced.
- **Rollback:**
  - Sample: the saved snapshot `sortie-samplerunner-backup-20261208-prescrubfix`.
  - Docs: the stopped VM `bx_eds8w4t8` (`sortie-docsrunner-backup-20261208-prescrubfix-stopped`), kept by Boat for 14 days. Boat's saved-snapshot quota (10) was full, and no existing saved snapshot was deleted.
  - Worker: `run.ts deploy --rollback --version PREVIOUS_VERSION_ID --base CURRENT_VERSION_ID`.
  - Board: `/opt/sortie-board/backups/20261208-retry-wording/index.ts`.

### Live proof

The session was started through the deployed Worker with Board's API key, from OCI. The key was never printed. Session `ses_01m9ac837k2cb7tw2fk2teraat` used agent `alex` (`dontAsk`, `push: false`) on `res-fortuitae/turborepo-remote-cache-api` at `9055402f` (branch `agent/rz1m7sgaefam`; `packages/config/oxlint.ts` sets `jsPlugins`).

| Check | Result |
| - | - |
| VM size | 4 vCPU, 8 GB |
| Sandbox | `CapEff 0`, `NoNewPrivs 1`, 4 PIDs visible |
| `bun install` | `665 packages installed`, `rc=0`; `oxlint oxfmt turbo tsc alchemy` linked in `.bin` |
| `bun add -d is-odd@3.0.1` | `rc=0`; `package.json` changed |
| `bun run lint` (oxlint 1.89, JS plugins) | warnings only, `rc=0`, no panic |
| Credential variables set | 0 |
| `ASCII_TOKEN` holds a real JWT | 0 |
| `/run/ascii-secrets/env.sh`, `~/.ascii/host-token`, `~/.claude.json` | hidden |
| Writes to `.git/config`, `.git/hooks/pre-commit`, `~/.sortie/x`, `~/.profile` | denied |
| Pushed branch or PR | none: the branch 404s on GitHub, and `pullRequest` is null |

The first proof session, `ses_01m9abyc22mk600d0wk9xz1r4v` on bundle `1b85cd79…`, exposed the `dontAsk` network denial that the harness, which then ran only `acceptEdits`, had missed. The harness now runs both modes.

### Limitations and follow-ups

- **Network:** the sandbox's network is now *open* to every public host, as it effectively was under the scrub. Loopback and metadata hosts are denied by literal name; the CLI's own resolved-address checks were not audited.
- **Separate network namespaces:** each sandboxed command has its own network namespace. A server started in one Bash call cannot be reached on `localhost` from another. Start it and its client in one command, as Playwright's `webServer` does.
- **No `sudo`:** `NoNewPrivs` blocks `sudo` inside the sandbox, as before. Browser system libraries (`playwright install-deps`) must be in the snapshot. The browsers themselves install under the scratch `XDG_CACHE_HOME`. This was not tested live.
- **CLI-mandated write protection remains:** `.vscode`, `.idea`, `.mcp.json`, `.gitmodules` and `.claude/{settings*,agents,commands,hooks,skills,…}` in the repository cannot be written from Bash. The agent's Edit/Write tools are not sandboxed and are bounded by the runner's tool guard instead.
- **Nested repositories:** the runner's *rescue* path runs `git add` in repositories the agent created inside the checkout. Their config is agent-written, so a clean filter there would run outside the sandbox. This was already possible before the change and is not fixed here.
- **Placeholder list:** the excludes list in `SANDBOX_PLACEHOLDERS` is tied to CLI `2.1.326`. The harness's commit check catches drift on an SDK upgrade.
- **Probe-time token exposure:** a probe on the disposable `--no-env` VM `bx_ubf63csb` printed that VM's box-scoped `ASCII_TOKEN` into this session's transcript (from `~/.bashrc`). The VM was deleted.
- **Not verified live:** a write agent (`acceptEdits`, push) end to end, and the original Board feature `bd-35a99a53ff1b46f86a14a375742dfd7f`. The harness covers the `acceptEdits` sandbox path.

[cc-sandbox]: https://code.claude.com/docs/en/sandboxing
[cc-env]: https://code.claude.com/docs/en/env-vars
[boat-ready]: https://docs.boat.dev/readiness.md
[boat-saved]: https://docs.boat.dev/snapshots/whats-saved.md
[boat-sizes]: https://docs.boat.dev/machines.md
[kernel-overcommit]: https://docs.kernel.org/mm/overcommit-accounting.html
[oxc-pool]: https://github.com/oxc-project/oxc/blob/oxlint_v1.89.0/crates/oxc_allocator/src/pool/fixed_size.rs#L112
[oxc-unix]: https://github.com/oxc-project/oxc/blob/oxlint_v1.89.0/crates/oxc_allocator/src/arena/fixed_size/unix.rs
[oxc-20331]: https://github.com/oxc-project/oxc/issues/20331
[oxc-22966]: https://github.com/oxc-project/oxc/issues/22966
