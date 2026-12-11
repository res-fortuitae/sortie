# Connecting sortie

Do sections 0 to 2 first, then any of the triggers. Production setup progress and live checks are recorded in [PRODUCTION-SETUP-PLAN.md](PRODUCTION-SETUP-PLAN.md).
**Unverified** marks what rests on vendor documentation or inference only.

| | Trigger | Guide |
|---|---|---|
| GitHub | `/sortie <agent> …`, label `agent:<name>` | [connecting/github.md](connecting/github.md) (the App itself is always required) |
| Linear | delegate, mention, `agent:<name>` in the request, label `agent:<name>` on the issue or project | [connecting/linear.md](connecting/linear.md) |
| Slack | `@sortie <agent> …`, DM, `/agent` | [connecting/slack.md](connecting/slack.md) |
| HTTP API | signed `/v1` requests | [connecting/http-api.md](connecting/http-api.md) |
| Vercel Board | a task on a Board, through its own listener | [connecting/board.md](connecting/board.md) |

## 0. Prerequisites and deploy

You need Bun (CI uses 1.4.4), a Cloudflare account with Workers, Durable Objects, Queues and R2 enabled
(plan limits: unverified), a paid Boat plan, a Claude subscription, and a GitHub App. For `alchemy dev`
also a public tunnel, for example `cloudflared`.

### Settings

Every setting is read in `apps/control-plane/src/Settings.ts` when Alchemy plans, and bound onto the Worker:
after a change, deploy again.

| Required | Value |
|---|---|
| `ENCRYPTION_KEY` | `openssl rand -base64 32`. Seals stored credentials and signs links. Changing it makes every stored credential unreadable |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` | The GitHub App. Required even when GitHub is not a trigger |

| Optional group | Variables | When unset |
|---|---|---|
| Admin page | `ADMIN_PASSWORD` (`openssl rand -base64 24`) | `/admin` is 404, and no app can be installed |
| Claude | `CLAUDE_CODE_OAUTH_TOKEN` | `subscription` agents need a token on `/admin`; `boat` agents use Boat-managed credentials |
| Boat | `BOAT_ENVIRONMENT` | Required for `boat` agents; other modes use the default environment with credential injection disabled |
| GitHub trigger | `GITHUB_WEBHOOK_SECRET` | `/hooks/github` is 404 |
| Linear | `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET` (all or none) | `/hooks/linear` is 404 |
| Slack | `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` (both or none) | `/hooks/slack` is 404 |
| HTTP API | `HTTP_API_KEYS` and/or `HTTP_INTEGRATION_SECRET`; `HTTP_CALLBACK_HOSTS`, `HTTP_MAX_DEPTH` (default 3, at most 10) | `/v1` is 404 |
| MCP | `MCP_SECRETS` | Servers with `Bearer` auth answer 502 |
| Agent source repository | `SORTIE_AGENT_SOURCE_REPOSITORY` (`owner/name`, case-insensitive) | Optional. Set to the repository containing your deployed agent declarations |
| Origins | `PUBLIC_URL` (links, OAuth redirects), `VM_PUBLIC_URL` (how VMs reach the Worker) | The origin of the request that started the session. An empty value counts as unset |
| Cap | `SESSION_MAX_SECONDS` | 4 hours |
| Upstreams | `GITHUB_API_URL`, `GITHUB_WEB_URL`, `GITHUB_GIT_URL`, `LINEAR_API_URL`, `LINEAR_AUTHORIZE_URL`, `SLACK_API_URL`, `ANTHROPIC_API_URL` | The real services. Set only for the local fakes |

Who may trigger, as platform ids (comma-separated, never names):

| Variable | Empty means |
|---|---|
| `OWNER_GITHUB_USER_IDS`, `OWNER_LINEAR_USER_IDS`, `OWNER_SLACK_USER_IDS`, `OWNER_SLACK_TEAM_IDS` | nobody |
| `OWNER_GITHUB_REPOSITORY_IDS`, `OWNER_GITHUB_INSTALLATION_IDS`, `OWNER_LINEAR_ORGANIZATION_IDS` | any (the user list still applies); but the Linear app installs only in a listed organization |
| `OWNER_HTTP_USER_IDS` | any requester id: the signing key is the authentication. When set, the first id is the default requester |

### Point it at your repository

The shipped environments target `res-fortuitae/sortie`; all three agents allow `res-fortuitae/*`.
For another organization, update both the environments and agent repository patterns, and install
the GitHub App on the repositories the agents may use.

An agent works in one repository per session:

| Trigger | Repository |
|---|---|
| GitHub | the repository of the issue or pull request |
| Slack | `@sortie coder repo:owner/name …`, else the environment's |
| Linear | `repo:owner/name` in the request (or the description of an issue you wrote), else the issue's `repo:owner/name` label, else the project's, else Sortie asks |
| HTTP API and Board | the `repository` field, else the environment's |

The environment's repository is baked into its snapshot and starts fastest. Any other is cloned at start, so
`setupCommands` run in it too: keep them generic, or give a repository with a different toolchain its own
environment and agent.

### Deploy

```sh
bun install && bun run typecheck && bun test
export BOAT_API_KEY=…                                   # section 1
export CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=…   # or: bunx alchemy profile edit --add Cloudflare
bunx alchemy deploy --stage prod --env-file ~/.config/sortie/prod.env --dry-run
bunx alchemy deploy --stage prod --env-file ~/.config/sortie/prod.env
```

1. Write a new env file outside the repository (`.gitignore` covers only `.env` and `.env.*`) with mode 600. Do not
   copy `.env.example`: its upstream URLs point at local fakes.
2. The first deploy builds the Boat snapshots, which takes several minutes, and prints `url`. The webhook
   and callback URLs below are all under it, so the GitHub App and the other apps can be finished now.
3. Set `PUBLIC_URL` and `VM_PUBLIC_URL` to that URL and deploy again (recommended, not required).
4. `curl <url>/health` answers `ok`.

State is `.alchemy/` on this machine (`Alchemy.localState()`). It holds the minted Boat keys: protect it,
back it up, and deploy from the same checkout. Logs: `bunx alchemy logs --stage prod --env-file … --tail`.
The API token's exact Cloudflare permissions are unverified; the profile sign-in avoids choosing them.

**Local:** follow the README quickstart. `alchemy dev` runs the Worker on port 1337 and needs no Cloudflare
account, but VMs are real. Linear events must be signed by the fake and allowed:
`OWNER_LINEAR_USER_IDS=user_fake_1`, `OWNER_LINEAR_ORGANIZATION_IDS=org_fake`.

## 1. Boat

1. `curl -fsSL https://boat.dev/install | sh`, sign in, and **end the trial** (`Upgrade now` in billing). The trial cannot
   save snapshots and caps auto-stop at 2 hours; sortie needs both.
2. Create the deploy key. Alchemy mints narrower keys with it, so it must be `admin`:

   ```sh
   boat api-key create sortie-deploy --preset admin --ttl 365d
   ```

   Minted keys cannot outlive it: replace the key and deploy again before it expires, or VMs stop starting.
   The Worker gets a narrower key. It includes `network.write` because Boat requires it when
   applying the session environment network policy to a saved snapshot, even when that policy
   is tighter. That key is never injected into session VMs.

   It is used at deploy only. `BOAT_ORG` selects an organization. Alternative to the variable:
   `bunx alchemy profile edit --add Boat`.
3. Create a dedicated environment for session VMs, with an outbound allowlist and no inbound:

   ```sh
   boat env new sortie --safe-for-third-parties false
   boat env set sortie --github false --secrets false --boat-credentials false --agents-credentials true
   boat env set sortie --network allow --inbound boat-only \
     --allow <worker-host> \
     --allow api.anthropic.com
   boat env info sortie
   ```

   Set `BOAT_ENVIRONMENT=sortie`. The name must exist: Boat refuses an unknown one, and the session fails.

   | Host | Why |
   |---|---|
   | the host of `VM_PUBLIC_URL` | control WebSocket, git, MCP, rescue, and Claude for `api_key` agents. **Not** `github.com`: git goes through the Worker |
   | `api.anthropic.com` | Claude, for `subscription` agents |
   | your `setupCommands` | for example `registry.npmjs.org` (npm, Bun), `pypi.org` and `files.pythonhosted.org` |

   Add registries only when setup or tests download. Each allowed host is a way out for data. A change reaches VMs started later. Changing a policy needs the CLI sign-in or an `admin` key.
   Alchemy's `Boat.Environment` has no network setting, so this step is by hand.
4. Keep the AI proxy off: `boat ai proxy` shows it, `boat ai proxy off` turns it off. sortie never uses it;
   it costs a daily fee plus a fee per request.

Sortie disables account credential injection (`noEnv`) unless the agent explicitly uses `auth: "boat"`.
Boat-authenticated agents require a named environment configured as described below. Session VMs
have no snapshots or monitoring, auto-stop 7 minutes after the deadline, and are then deleted.

The shipped snapshot builders use the dedicated `sortie-build` environment with all credential sources
disabled. It needs access to Ubuntu mirrors, `registry.npmjs.org`, `bun.sh` and `github.com`.
`BOAT_ENVIRONMENT` selects the session environment, not the build environment.

**Unverified:** that the two hosts suffice for Claude Code on a subscription token (nonessential
traffic is disabled, other sign-in hosts are possible; watch the first run), the `on.boat.dev` runner port with
`boat-only` inbound from the Worker, and whether the Worker's own key may read deletion operations (the code
copes if not).

## 2. Claude

### Boat-managed subscription (this production deployment)

Agents configured with `auth: "boat"` use the Claude subscription connected in Boat Settings.
No `CLAUDE_CODE_OAUTH_TOKEN` is required in the deployment file. Boat supplies the login to
new VMs; Sortie passes it only to the isolated Claude SDK process.

The session Boat environment must enable **agent credentials only**, with GitHub, Boat,
secret-file and variable injection disabled. `safeForThirdParties` must be off to allow that
specific injection. Set `BOAT_ENVIRONMENT` explicitly. The `sortie` environment is configured
this way for this deployment.

Boat's `noEnv` flag is permanent for snapshot descendants. The shipped production snapshot
configurations build in `sortie-build`, a dedicated environment with **all credential sources
disabled**, using `noEnv: false`. Create that environment before deploying. The checked-in Bun
patch exposes these build options in the pinned Alchemy Boat provider; ordinary snapshots
still default to `noEnv: true`. Do not build these snapshots in an environment containing
credentials, and do not reuse a protected snapshot as their base.

See [Boat AI credentials](https://docs.boat.dev/ai-credentials) and
[integrated agent keys](https://docs.boat.dev/integrated-agents/keys).

### Explicit subscription token (alternative)

```sh
claude setup-token     # on your own machine; prints a one-year sk-ant-oat… token
```

1. Open `<url>/admin`. User name: anything. Password: `ADMIN_PASSWORD`.
2. Paste the token, optionally a label and expiry (default: 365 days from now), and save. It is sealed in
   a Durable Object. `CLAUDE_CODE_OAUTH_TOKEN` is only used while nothing is stored there, and has no known expiry.

- **Rotation:** sessions and the admin page warn within 30 days of expiry. Run `claude setup-token` again and
  save; running sessions keep the old token. Saving also clears a usage cooldown. How to revoke a token at Anthropic is not documented in
  our sources.
- **Limits:** the 5-hour and weekly limits of your plan, shared with your own Claude use and by every VM.
  On a limit, sessions wait for the reset. At most 3 sessions run at once, others queue. `maxBudgetUsd`
  is a runaway guard on an estimate, not a bill.
- **Exposure:** the token is in the VM's agent process while it runs. It is withheld from the agent's own
  subprocesses, but the VM is the boundary. The network allowlist limits where it could be sent.

**Policy, plainly.** Anthropic documents `setup-token` for scripts and says plan limits assume ordinary,
individual use of Claude Code and the Agent SDK. Its terms forbid offering subscription login in a
product, routing other people's requests through your plan, and sharing your account. sortie is built for
**one owner, their own token, their own VMs**. Even then, a bot started from Slack or Linear, with a token stored in your Worker,
is a gray area no source settles. Do not add other people to the allowlists on a subscription. Read the
[current terms](https://code.claude.com/docs/en/legal-and-compliance) yourself; this is not legal advice.

**API key instead:** set `auth: "api_key"` in an agent. Claude then goes through `/llm` and the real key never
enters the VM. Add the key (`sk-ant-api…`) on the page shown after installing the Linear app (workspace key;
the form works for an hour, reinstall to get another) or on the settings link a session sends when no key is
found (your own key, valid 7 days). Team or product use must use this. The proxy meters every answer against `maxBudgetUsd` itself, at
[Anthropic's list prices](https://platform.claude.com/docs/en/about-claude/pricing) (`apps/control-plane/src/LlmUsage.ts`); a model it does
not know is billed as the dearest one, so update the table with a new model. Code execution time is not counted. It refuses the next request
once the budget is spent, so concurrent requests can overshoot it.

## 3 to 7. Triggers

[GitHub](connecting/github.md), [Linear](connecting/linear.md), [Slack](connecting/slack.md),
[HTTP API](connecting/http-api.md), [Vercel Board](connecting/board.md).

An unknown agent name is always an error, never the default agent. The default (`coder`) is used only where
a trigger names none: a bare `/sortie`, a Linear delegation, or a Linear mention with no text.

## 8. MCP servers

Three are registered in `agents/mcp.ts`: `linear` (the configured workspace app install, automatically refreshed),
`github` (served by the control plane), and `board` (credential per session). All three agents have Linear and
GitHub access. Reviewer has explicit read tool allowlists; planner and coder may also write. Board appears only
when a request brings its credential. Update the Linear install tenant ID in `agents/mcp.ts` for another workspace.

1. Register it:

   ```ts
   server({
     name: "docs",
     description: "Internal documentation search.",
     url: "https://docs.example.com/mcp",      // streamable HTTP, https only
     auth: { _tag: "Bearer", secret: "docs" }, // or { _tag: "None" }, { _tag: "Session" }
     denyTools: ["delete_page"],
     // allowTools: [...]                       // absent: every tool
   }),
   ```

2. Grant it to an agent, narrowing further: `mcp: { docs: { allow: ["search", "read_page"] } }`.
3. Add the secret and deploy: `MCP_SECRETS={"docs":"…"}`. There is no page for these; rotate by deploying.

The VM reaches `/mcp/<session>/<server>` with its session bearer. The Worker adds the real credential, hides
and refuses tools outside the policy (names are exact), and records each call without its arguments.
Interactive MCP OAuth sign-in and stdio servers are not supported. `Install` auth reuses a configured integration's
OAuth installation through `TenantTokens`, including refresh; no upstream token enters the VM. A missing install
or secret is a 502 for that server; the session still runs.

A `Session` server's credential comes with the `/v1` request, per session; see [the HTTP API](connecting/http-api.md#per-session-mcp-credentials).

### GitHub tools and temporary access

`/mcp/<session>/github` rechecks the session bearer and agent grant on every request. Tools implicitly use only
the session repository; caller-provided owners, repositories, URLs and PR heads are refused. Installation tokens
are narrowed to that repository and each operation's `issues` or `pull_requests` read/write permission. Access
ends when the session stops or expires. The Worker audits tool names and decisions, without arguments.

Tools list/read PRs, changed files, issues and comments; create draft PRs from the session branch; update PR
titles/descriptions; create/update issues; and post comments. Merge, delete and arbitrary GitHub API requests
are not exposed. New code is pushed at the end of a turn, so create its PR in a follow-up or let the existing
runner open it. This is a session-duration grant; timed mid-session escalation is not implemented.

Personal repositories under `StvyaSharma/*` and organization repositories under `res-fortuitae/*` are allowed.
The GitHub App must also be installed on each selected repository with Contents, Pull requests and Issues
permissions. To install the org-owned App on a personal account, its distribution must permit other accounts.
Repository privacy remains unchanged.

## 9. Agents and environments

**Agent:** scaffold and register a named agent from a role template:

```sh
bun run agent:add debugger
bun run agent:add architect --template planner --model opus --effort high
bun run agent:add security-reviewer --template reviewer --model sonnet
bun run agent:add --help
```

The default template is `coder`. The command copies the template's complete folder, changes the name and any
specified model/effort/description, then adds the import and registration to `agents/index.ts`. It refuses
invalid names and existing agents. Main-model overrides preserve any subagent's own model.

Edit `agents/<name>/instructions.md` for its purpose and `agent.ts` for its configuration. Templates inherit
repository access, MCP permissions, tools and handoffs: `coder` can edit/push, `planner` plans and can write
through MCP, and `reviewer` has read-only MCP grants. Keep those permissions appropriate to the new role.
The new agent can hand off to its template's targets; edit other agents' `handoffs` if they should hand off
to this new name. The default agent stays unchanged.

Run `bun run typecheck` and `bun test agents/test`, then deploy with your usual Alchemy command. Once deployed,
use `/agent debugger <task>` in Slack or `@Sortie debugger <task>` in Linear. Scaffolding itself does not deploy.

Rules (checked by `bun test` and at start-up, `agents/src/Compile.ts`):

- `name` matches `^[a-z][a-z0-9-]{1,31}$`; `environment` is the id of a registered one.
- Every agent has every built-in tool, and none of them asks first. `tools.deny` is the only control: a bare name
  (`WebSearch`) removes a tool, a scoped rule (`Bash(git push *)`) blocks just those uses. A subagent has its
  parent's tools; its own `deny` blocks more.
- `openPullRequest` needs `git: { push: true }`.
- Skills: `skills/<skill>/SKILL.md` with frontmatter `name` and `description`, imported with `?raw`.
- `repositories` lists repositories beyond the environment's own: `owner/name`, or `owner/*` for every repository of
  that owner. A trigger in any other repository is refused, and so is the agent source repository unless
  `allowAgentSource` is set.
- `repoConfig` defaults to `"none"`. Use `"text"` to quote root `CLAUDE.md` and `AGENTS.md` as untrusted context, or `"trusted"` to enable Claude project settings.
- `allowAgentSource: true` explicitly gives the agent access to a checkout containing all deployed agent declarations. It defaults to false.
- Optional: `result` schema, `handoffs`, `limits`, `auth`, `subagents`, `mcp`.

**Environment:** copy `environments/sample/`, set `id`, `repo`, `workdir` (under `/home/user`), `sandboxType`,
`setupCommands` (every session) and `setup` in `snapshot.ts` (baked once, commands of at most 10 minutes), give
the snapshot a new id, and add it to `environments` in `environments/index.ts`. Install the GitHub App on the
repository. Deploy builds the snapshot.

## 10. Another integration

1. A package like `packages/integration-linear`: `Integration` from `packages/core/src/Integration.ts` as a `Layer`.
   Required: `id`, `decode` (verify the signature, apply `TriggerAllowlist`, return events), `acknowledge`, `reporter`.
   Optional: `deliver`, `deliveryId`, `respond`, `enrich`, `usage`. OAuth installs are an `InstallFlow`, added in
   `apps/control-plane/src/InstallFlows.ts`.
2. Its settings in the package's own `Config.ts` with `whenConfigured`, named in `apps/control-plane/src/Settings.ts`; its
   owner ids in `OwnerSettings` (`packages/core/src/Settings.ts`), and its actor in `TriggerAllowlist.ts`.
3. One line in `enabled` in `apps/control-plane/src/Integrations.ts`, and the package in that
   `package.json` and `tsconfig.json`, and in the root `tsconfig.json`. The webhook is `/hooks/<id>`.

A task's `body` is instructions: only the allowlisted person's own words. Everything else goes in `context`.
If the other system can sign requests itself, use the HTTP API instead: no code here.

## 11. First run

- [ ] `/health` answers `ok`; `/admin` shows "expires on".
- [ ] Environment names a private repository with the GitHub App installed.
- [ ] `sortie-api.sh GET /v1/agents` lists the agents (or comment `/sortie planner Summarise this repository`).
- [ ] On a newly booted Boat VM from the snapshot, run the following as the session user before the first agent run.

  ```sh
  command -v socat &&
    /usr/bin/bwrap --new-session --die-with-parent --ro-bind / / --bind /tmp /tmp \
      --dev /dev --unshare-pid --unshare-user --cap-drop ALL --proc /proc \
      --disable-userns -- /bin/true
  ```

- [ ] A read-only run (`planner`) ends `completed`.
- [ ] A `coder` run pushes a branch and opens a pull request.
- [ ] `boat list --all` shows no session VM left after it ends.
- [ ] The VM kept its policy: during a run, `boat network get <id>` shows `source` environment, status `enforced`.
- [ ] Stop works (`stop`, the stop button, or `POST …/stop`).
- [ ] Someone off the allowlist is refused.

| Symptom | Cause |
|---|---|
| Deploy fails on a setting | Missing required one, or a group half set (Linear, Slack) |
| Clone, push or comment fails with a key error or GitHub 401 | Wrong App ID, or the private key is PKCS#1. Convert it ([github.md](connecting/github.md)) |
| Deploy fails building a snapshot | Boat trial, or the default Boat environment's policy blocks downloads |
| `/hooks/<app>` 404 | Its settings were unset at deploy |
| Webhook 401 / 400 / 503 | Wrong secret or stale clock / malformed / a lookup or the queue failed (the app retries) |
| Webhook 200, nothing happens | Not a trigger, or not allowlisted. GitHub is silent to strangers. `alchemy logs` says why |
| "No agent named …" | The first word is read as the agent |
| `repository_not_allowed` | The repository falls outside the agent's repository grant, or the agent source repository requires `allowAgentSource: true` |
| `sandbox_isolation_unavailable` or bubblewrap failure during snapshot build | Run the first-run probe as the session user. Check that bubblewrap and socat are installed and the kernel permits unprivileged user namespaces for bubblewrap. If Ubuntu's AppArmor restriction applies, verify the bubblewrap profile is loaded after boot. Keep the Claude subprocess environment scrub enabled |
| `needs_credentials` | No Claude token on `/admin` (or no API key) |
| `claude_auth_expired` | Replace the token |
| Waiting, "usage limit" | Plan limit; it resumes by itself |
| `queued` for long | 3 sessions already run |
| `provision_failed` / `provision_timeout` | Unknown `BOAT_ENVIRONMENT`; or the VM cannot reach `VM_PUBLIC_URL` (allowlist, dead tunnel); or the minted Boat key expired |
| Warning "The push to … failed" | App not installed, no Contents write, or the push touches `.github/workflows` (needs Workflows, which sortie does not request). The work is a rescue link, good for a day; `GET /v1/sessions/<id>` gives a new one. Kept 30 days |
| "Sortie could not start this session; an internal service was unavailable" | The queue retried for a quarter of an hour, then gave the event up to its dead-letter consumer. Ask again, or redeliver the webhook |
| "Stored token cannot be read" | `ENCRYPTION_KEY` changed. Add it again |

### Repository questions in Slack and Linear

A new Slack or Linear request without an explicit repository (or a Linear repository label) waits for the requester to choose one. There is no silent environment-repository fallback for these conversations. Sortie asks in the same thread/session, retains the task for 24 hours, and provisions no sandbox until the requester replies with `owner/name`, `repo:owner/name`, or a GitHub repository URL. Existing sessions retain their selected repository. GitHub issue/PR triggers already identify their repository; programmatic HTTP requests retain their existing environment-default behavior.
