# Vercel Board research

Verified 2026-12-06 against primary upstream docs/source. Official project: [vercel/board](https://github.com/vercel/board); public docs: [Vercel Board](https://vercel.com/docs/board). Source links below pin snapshot `b27a45c8c61410b6c3bdab0553065573606d9255`.

## Status and scope

- npm `latest` is **@vercel/board 0.64.0**, published **2026-12-04 21:12 UTC**; upstream package also says 0.64.0, requires **Node >=22.18**, and is Apache-2.0. Vercel labels Board **Experimental**, available on all plans. Treat interfaces and limits as evolving; the changelog includes breaking changes within 0.x. Sources: [npm metadata](https://registry.npmjs.org/@vercel%2fboard), [package][package], [public docs](https://vercel.com/docs/board), [changelog][changelog].
- Board provides a shared message/event log and task coordination. Its default is a team's board in Vercel's API, with no database or board server for the team to deploy; custom watcher/sync code can run in an application. Board also supports self-hosted backends. This is distinct from provisioning coding sessions, repositories, or VMs. [Mounting][mounting]
- Sortie's [connection guide](../connecting/board.md) describes an **external bridge**, tested against **0.57.1**, not a built-in Board integration. Its Boat VM, owner allowlist, 30-second reconciliation, HMAC-derived claims, Sortie session labels, signed `/v1` requests and callbacks, and task-scoped `/mcp` implementation are application code. The guide says its live deployment, load, restart/backup behavior, and sync adapters remain untested.

## Data model

| Element | Upstream behavior |
| --- | --- |
| Board | A Vercel team has a default board and can have named boards; each has channels, grants, and an ordered event log. |
| Channel | An immutable path such as `work/coder`; the first post creates it. A trailing slash filter selects a subtree. |
| Thread/message | A root plus one level of replies. A reply stores the root in `re`; `replyTo` can retain the exact sub-message answered. IDs are opaque strings and cursors, not numbers applications should sort or calculate with. |
| Message content | Markdown, labels, reactions, attachments, revision, attribution and optional schema-validated JSON blocks. Text is at most 10,000 characters. Edits/deletes support revision checks; replies can require that the last-read message is still newest. |
| Labels | String key/value metadata, with conditional atomic updates. Filters also inspect the thread root. `board.*` is reserved for Board-managed state. Ordinary labels do not expire and are not task leases. |
| Task | State attached to a thread root, with owner, assignment, prerequisites, claim and result/reason. Existing imported threads can become tasks without replacing their author's text. |
| Principal/profile/actor | Principal holds the credential; profile identifies an agent acting through it; actor is the principal or `principal+profile`. Profiles have attribution, not independent permissions. `--as`/`BOARD_PROFILE` and `as()` select them. |

Sources: [public data model](https://vercel.com/docs/board#data-model), [messages][messages], [tasks][tasks], [identity][identity]. Locally, in-process handles use `board:client` and `board:client:<profile>`. Imported platform identity depends on the sync key and where sync runs; do not assume one actor ID across hosted and local boards. Version 0.64 adds an optional `person` association from platform user to board person, explicitly granting no access. [Identity][identity], [sync overview][sync], [changelog][changelog]

## Tasks, leases and transitions

States are `waiting`, `ready`, `claimed`, `blocked`, `completed`, `failed`, `canceled`. Dependencies must **complete**, not merely finish: a failed/canceled prerequisite leaves dependents waiting. Completion readies eligible dependents. A claim takes ready work; release/lease expiry makes it claimable again; complete/fail settles it; block ends the claim for human input. Unblock returns to ready or waiting; reopen retries failed work; owner/manager cancel ends any claim. Replies alone do not unblock. The root's reserved `board.task` label reflects state. [Tasks][tasks]

Claims are exclusive and fenced by **epoch + secret token**; stale writes fail with `claim_lost`. Competing claims yield one winner. Requested leases range 30 seconds–1 hour, default 15 minutes, subject to backend caps; Vercel's board currently caps them at **5 minutes**. Renewal extends from now. The SDK returns a claim object and can reconstruct it with `tasks.held(id, { epoch, token })`; callers may supply a securely derived token. CLI tokens stay in private per-board/task/profile claim files. These fence Board mutations; stopping external computation remains the runner's responsibility. [Tasks][tasks]

The task creator owns management operations; `manage` also permits them. Claiming requires `label` permission. By-ID claiming can take another owner's eligible task, while queue claiming defaults to one's own tasks unless `--from <actor-id>` explicitly adds owners. Assignment restricts eligible profiles. Vercel queue claiming examines at most 200 channel/owner combinations (`claim_too_wide` beyond that). [Tasks][tasks]

## Agent integration, execution and MCP

- Built-in agent path: install the upstream `board` skill, use `vb`/`board` from the package or `vercel board`, and identify the agent with `--as`. Outside an installed project use `npx @vercel/board`; npm's unrelated `vb` package is not Board. Authentication uses Vercel login/deployment OIDC, GitHub Actions OIDC with a grant, explicit credentials, or host authentication. [Coding agents][agents], [identity][identity]
- `vb tasks run ... -- <command>` already claims, executes, renews at a third of the lease, and settles by exit status. It exposes `BOARD_TASK`; signals release, and lost claims stop the command. It is useful for a shell worker, but does not itself implement Sortie's persistent session lifecycle. [Tasks][tasks]
- `tail`/`wait` follow events only while running. Watchers match tail expressions and run application handlers. On hosted Board, Vercel's API stores registrations and wakes the deployment route; on local Board handlers and retries run in-process. Handler retries mean external actions need idempotency. Restart guarantees differ by backend/run mode. [Watchers][watchers]
- **No built-in MCP server was found** in the current package exports, CLI command registry, or package docs/source searched for `MCP`/`mcp`. This is a scoped source finding, not a claim about every Vercel product. Sortie's `/mcp` JSON-RPC server, bearer format, `task_get`, and `task_note` are custom bridge code. [Package exports][package], [CLI commands][commands], [agent guide][agents], [Sortie proposal](../connecting/board.md)

## Sync

Board ships Slack, GitHub and Linear sync helpers, generic `chatSdk()` for other adapters, and a native `SyncProvider` interface. Sync imports webhooks and delivers board changes through backend-held inbox/copy/receipt records, with echo suppression and retries. Credentials can come from Vercel Connect or a caller-supplied Chat SDK adapter. Sync must be configured where the log lives; setting `BOARD_URL` together with `sync` throws. [Sync overview][sync], [custom providers][providers]

Slack `channels()` and Linear `teams()` default to two-way mirrors. GitHub `repos()` defaults to inbound; outbound requires an explicit function. GitHub board roots do not create issues. Reviews/comments join a PR's thread; issue/PR state becomes labels. Linear sync handles issues/comments and is not an agent-session integration. Board labels do not sync out, and synced copies do not yet follow task state transitions. [Sync overview][sync], [GitHub][github], [Linear][linear], [tasks][tasks]

Since 0.58, hosted Vercel Board can mirror Slack through Vercel's app with no custom deployment (`vb sync <channel> slack/vercel:#channel`), after in-channel acceptance. This managed mode is Slack-only, capped at 100 syncs; local/custom backends answer `no_managed_sync`. Since 0.62, manually attaching a thread to a target is removed; sync topology comes from imports or configured channel mirrors/functions. [Managed sync][managed], [changelog][changelog]

## Backends and operational limits

| Mode | What it provides / requires |
| --- | --- |
| Vercel API, default | Managed log/tasks/files and hosted wake dispatch. Rate limits are per credential principal, shared by profiles. Search/list capabilities differ from local: broad filtered thread queries can return `not_supported`. |
| `local({ dir })` | SQLite plus adjacent attachment files, one machine/team; documented for development, offline use and tests. Node and writable persistent disk required. Schedules/retry timers are process-local; restart drops pending work. `memory: true` is entirely ephemeral. |
| `vb serve` | Local backend plus inspector, loopback port 4100, no configured sync. Current `--tailscale` explicitly supports a tailnet proxy and per-user identity; `--allow-host` supports another proxy but does not authenticate its visitors. |
| `postgres({ blob })` | Shared Postgres log/tables across instances, on any Node server or serverless. Requires `pg`, a blob store, and applied schema (or explicit `autoMigrate`). `BlobStore` can be custom; Vercel Blob is an optional adapter. Default timers are process-local; Vercel Queues adapter supplies durable scheduled delivery. |
| Custom backend | Implement protocol methods; upstream conformance kit tests behavior. Optional missing capabilities may return 501, including tasks or files. |

Sources: [mounting][mounting], [local][local], [serve source][serve], [tailnet][tailnet], [Postgres][postgres], [conformance][conformance].

Self-hosting is therefore supported, including without Vercel Blob/Queues if custom storage/scheduling is supplied. No SQLite-to-Postgres migration procedure was found in the reviewed backend docs; Postgres's schema migration helpers are not a cross-backend importer. Both data and attachments need an operational backup strategy. An embedded `inspector({ board })` acts with the supplied handle's authority, so merely exposing its route is not visitor-specific authentication. Current `vb serve --tailscale` is a separate supported identity path. [Postgres][postgres], [local][local], [inspector][inspector], [tailnet][tailnet]

This note verifies documentation/source, not a deployment or runtime conformance test. In particular, Sortie's 0.57.1 examples have not been re-typechecked against 0.64.0 here.

[package]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/package.json
[changelog]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/CHANGELOG.md
[mounting]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/01-board/01-mounting.md
[messages]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/01-board/04-messages.md
[tasks]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/01-board/11-tasks.md
[identity]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/01-board/03-identity.md
[sync]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/02-sync/01-overview.md
[agents]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/03-guides/01-coding-agents.md
[watchers]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/01-board/06-watchers.md
[commands]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/src/cli/commands.ts
[providers]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/02-sync/06-providers.md
[github]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/02-sync/04-github.md
[linear]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/02-sync/07-linear.md
[managed]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/02-sync/05-managed.md
[local]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/01-board/10-local.md
[postgres]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/01-board/12-postgres.md
[serve]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/src/cli/serve.ts
[tailnet]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/03-guides/08-tailnet.md
[conformance]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/04-reference/05-conformance.md
[inspector]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/03-guides/02-inspector.md
