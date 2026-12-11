# Board bridge

A private [Vercel Board](https://vercel.com/docs/board) (0.64.0, Postgres) for the owner, a durable feature
coordinator, and a public machine gateway, in one Node process. Deployed on OCI on 2026-12-06. The Alchemy Worker
deployment, signed agent discovery, private Tailscale UI, signed Slack challenge, GitHub reads in both accounts,
and read-only planner sessions against both accounts were verified live. Direct Board and Slack self-answers,
plus Linear delegated research and its final reply, were verified on 2026-12-06; see
[the acceptance record](../../docs/BOARD-LIVE-ACCEPTANCE.md). A complete feature-to-reviewed-PR run
has not yet been exercised live.

```
owner ── Tailscale Serve ──▶ 127.0.0.1:4100  /api/board (Board protocol)   owner login only
                                              /ui        (inspector)        acts as the verified owner
Sortie ─ signed callback ─▶ ┐
agents ─ task bearer ─────▶ ├ Tunnel ▶ 127.0.0.1:4200  /sortie  /mcp  /api/board/webhooks/slack   (404 otherwise)
Slack / Linear ─ signed events ─▶ provider webhook routes on the same machine gateway
```

`node --experimental-strip-types src/main.ts` (Node ≥ 22.18; 24 verified). Exit 78 means invalid configuration; the
message names variables, never values.

## Configuration (environment only; no file is read)

| Variable | |
|---|---|
| `BOARD_DATABASE_URL` | Board's own database (applies Board's schema via `autoMigrate`; needs CREATE) |
| `BOARD_COORDINATOR_DATABASE_URL` | optional; coordinator and bridge tables (schemas `sortie_coordinator`, `sortie_board`). Defaults to the above |
| `BOARD_LISTENER_SECRET` | ≥ 32 chars. Derives Board claim tokens and MCP bearers. Not a Sortie key |
| `BOARD_SORTIE_URL`, `BOARD_SORTIE_KEY_ID`, `BOARD_SORTIE_HTTP_KEY_SECRET` | signed `/v1` client; the same key verifies callbacks |
| `BOARD_PUBLIC_URL` | HTTPS origin of the public gateway. Callback `…/sortie` and MCP `…/mcp` are built from it (its host must be in Sortie's `HTTP_CALLBACK_HOSTS`/MCP allowlist) |
| `BOARD_PRIVATE_URL` | HTTPS origin Tailscale Serve presents; becomes Board's URL (`…/api/board`) and the required `Host` |
| `BOARD_OWNER_LOGIN` | Tailscale login of the only person let in (`owner@example.com`). Owner actor = `tailscale:user:<login>` |
| `BOARD_OWNER_ACTORS` | optional extra exact Board principals (no profile) whose tasks/replies are owner words |
| `BOARD_DEFAULT_REPOSITORY` | optional `owner/name`; otherwise Board holds the request and asks in its thread (Board, Slack or Linear) for `repo=owner/name` (a `repo` label + unblock also works) |
| `BOARD_DIRECTORY` | absolute path; attachments under `attachments/` (mode 0700). Back it up with the database |
| **added** `BOARD_PRIVATE_PORT` / `BOARD_PUBLIC_PORT` | defaults 4100 / 4200; both bind 127.0.0.1 |
| **added** `BOARD_INTAKE_CHANNEL` | default `features` |
| **added** `BOARD_RESEARCH_PLANNER_AGENT` | default `planner-research`; the writer `planner` is refused |
| **added** `BOARD_RESEARCH_HUGO_AGENT` | read-only research agent (e.g. `hugo-research`); unset ⇒ product research is skipped with a recorded note, never run on the writer `hugo` |
| **added** `BOARD_MAX_ACTIVE_SESSIONS` / `BOARD_MAX_DISPATCHES_PER_DAY` | defaults 20 / 0 (0 disables the daily cap) |
| **added** `BOARD_SORTIE_HANDOFF_FENCE_DEPTH` | optional; set equal to the deployment's maximum depth so sessions cannot hand off (unverified against the deployment) |
| **added, all-or-nothing** `BOARD_SLACK_SIGNING_SECRET`, `BOARD_SLACK_BOT_TOKEN`, `BOARD_SLACK_TEAM_IDS`, `BOARD_SLACK_OWNER_USER_IDS` | Slack intake; comma-separated `T…`/`U…` allowlists |
| `BOARD_GITHUB_APP_ID`, `BOARD_GITHUB_PRIVATE_KEY_BASE64`, `BOARD_GITHUB_INSTALLATIONS` | Read-only review observer; installations is an owner-to-installation-ID JSON map for `res-fortuitae` and `StvyaSharma` |
| `BOARD_LINEAR_CLIENT_ID`, `BOARD_LINEAR_CLIENT_SECRET`, `BOARD_LINEAR_WEBHOOK_SECRET` | Separate Board Linear app |
| `BOARD_LINEAR_OWNER_USER_IDS`, `BOARD_LINEAR_ORGANIZATION_IDS`, `BOARD_LINEAR_TEAM_IDS`, `BOARD_LINEAR_APP_USER_ID` | Exactly one owner user; organization/team allowlists |
| `BOARD_LINEAR_ACCESS_TOKEN`, `BOARD_LINEAR_TOKEN_EXPIRES_AT` | App actor token and expiry in epoch seconds; renew through protected provisioning before expiry |

## Trust model

- **Private**: every request must carry Tailscale's `Tailscale-User-Login` equal to the owner, `Host` equal to
  `BOARD_PRIVATE_URL`'s host, and not be cross-site. Board takes no bearer tokens. The inspector's client drops the
  profile the page asks for and forwards the owner's login, so everything written there is the owner's own
  (`tailscale:user:<login>`, no profile). A profile never grants authority. Anything on the host that reaches
  loopback can forge the header (same trust as `vb serve --tailscale`): keep the host's programs trusted.
- **Owner words**: a Board task starts a feature only if its root and task creator are exact owner actors, written
  on Board (not synced), with no profile. Agents' notes (profile `alex`, `board`, `slack`, …) are never owner replies.
- **Resume**: an owner reply in the thread (Board, Slack or Linear) resumes a blocked feature on its own; each owner
  message is handled once and answered. An unblock without a reply is put back on hold. Owner cancellation on Board
  (or `cancel` in a thread) cancels and stops sessions. A session that is merely quiet is never stopped.
- **Public**: only `/sortie`, `/mcp`, and the configured Slack/Linear webhook paths exist. Callbacks are HMAC-verified, persisted, then acknowledged; they
  only wake the reconciler, which reads Sortie's state. MCP bearers name one dispatch and are re-checked on every call
  (feature active, same generation, task running), so superseded attempts fail. Slack events need Slack's signature,
  an allowlisted workspace and an allowlisted user.
- **Fail closed**: no intake or dispatch until `GET /v1/agents` lists every mapped agent (`/healthz` on the private
  listener shows `ready`, `agentsChecked`, `missingAgents`).

## Behavior

The feature repository selects the sandbox checkout and the write target. It does not restrict read-only
GitHub research to that repository. Agents granted GitHub reads can use an explicit `repository` argument
with `get_repository`, `list_repository_files`, `get_file_contents`, and the issue/PR read tools for repositories
covered by their configured `owner/name` or `owner/*` patterns. The installed agents cover `StvyaSharma/*` and
`res-fortuitae/*`; the GitHub App must also be installed on the requested repository. Environment files are
withheld. Write tools and Git pushes remain bound to the session repository; researching another repository
does not move a feature's implementation target.

Small read-only questions may finish as `answered` from Alex's brief or synthesis. The actual answer is posted
to the Board thread and linked Slack/Linear conversation. This path never dispatches a writer and cannot
replace the review gates once implementation or a PR candidate exists.

Intake → coordinator stages (Alex brief, planner/Hugo research, Alex synthesis, coder, Felix+Milo, Iris, Nora+Hugo
verification). Verification dispatches use read-only `*-review` agents on the implementation's branch
(`baseBranch`) and must attest the SHA they actually inspected. Repair rounds send a follow-up to the original coder
session. A read-only question may instead end `answered` (Alex at brief or synthesis; the thread, Slack, and Linear receive the answer and the task completes with no PR). The success state for code is `reviewed_pr`: the Board task is completed with the PR URL and nothing is merged
or deployed. Every pass is level-triggered (30 s, or on a callback/Slack event) under a Postgres advisory lock.

## Remaining limitations

- A complete live feature workflow, coder repair follow-up, and the 23 h idempotency horizon remain unverified.
- GitHub verifies the current PR head and CI before accepting approvals and completing a task. No CI results is
  a hold, not success; the demo repository needs CI before its first feature can pass. All reported checks count.
  Head changes invalidate coordinator approvals, but an already-completed Board task is not reopened automatically.
- Sortie cannot start a session on an existing branch, so repairs need the original coder session to still exist;
  otherwise the feature blocks for the owner.
- Budgets are counts (concurrent sessions, dispatches per day), not cost. No GitHub issue intake here.
- Linear supports owner mentions/delegation through agent-session events, replies and Stop. Notification-only
  intake is disabled to avoid duplicate starts. Token renewal is intentionally refused on OCI: provision a new
  token through a protected local producer that appends it to `.env.prod` and delivers it to the host.
- Board's default timers are process-local (scheduled messages and retries restart lazily; leases do not depend on
  them). `local()`-style attachments are plain files; back up `BOARD_DIRECTORY` and Postgres off-host and rehearse.
- Edits to a task's root after intake are not re-read. An owner pausing an active task (blocking it manually) does not
  pause the coordinator. Slack replies are at-least-once.
- `chat`/`@chat-adapter/*` in package.json are unused by this source.
