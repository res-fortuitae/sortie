# sortie

On-demand coding agents, started from whichever app your team already uses. Every
session boots a fresh [Boat](https://boat.dev) sandbox running the Claude Agent SDK on your repo.
Progress streams back to the app that started the session, and the result lands as a GitHub PR.

Integrations are Effect Layers. Two ship today: **Linear** (Agents API: delegate or
@mention the agent on an issue) and a generic **signed HTTP/JSON** adapter. Slack,
Jira and others plug in the same way.

- **Control plane:** Cloudflare Workers, Queues and Durable Objects.
- **Sandboxes:** Boat (boat.dev) VMs, started from per-environment snapshots.
- **Infrastructure:** 100% Alchemy v2 (Effect): `@alchemy.run/cloudflare` and `@alchemy.run/boat`.
- **Code:** a Bun workspace in strict TypeScript.

> **Local control plane, cloud sandboxes.** `alchemy dev` runs the Worker and DOs
> in workerd; Linear, GitHub and Anthropic are faked by `apps/fakes`. Session
> sandboxes are real Boat VMs: you need a Boat API key, and the sandboxes reach
> the local Worker through a public tunnel (`VM_PUBLIC_URL`). Nothing else is
> deployed.

## Quickstart

```sh
bun install
cp .env.example .env            # then paste a PKCS#8 key into GITHUB_APP_PRIVATE_KEY (see comments)
export BOAT_API_KEY=boat_...    # or: bunx alchemy profile edit --reconfigure Boat
cloudflared tunnel --url http://localhost:1337   # put the https://….trycloudflare.com URL in VM_PUBLIC_URL
bun run fakes                   # fake Linear :4101, GitHub :4102, Anthropic :4103
bun run dev                     # alchemy dev → Worker on http://localhost:1337 (first run builds the Boat snapshots)
```

**Checks:**

```sh
bun run typecheck               # tsc -b + stack
bun test                        # unit tests (fast)
bun run test:e2e                # full flow under alchemy dev with real Boat sandboxes (needs BOAT_API_KEY)
```

`bun test` includes contract tests against GitHub's official OpenAPI description,
Linear's published GraphQL schema and SDK, and the official Anthropic SDK (see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#contract-tests-wire-shapes-checked-against-official-specssdks)).

The e2e test strips every cloud credential except Boat's and isolates `HOME` before
it runs `alchemy`. It needs `BOAT_API_KEY`, a tunnel (`cloudflared` on PATH, or
`E2E_VM_PUBLIC_URL`) and free ports 1337 and 4101–4103. It covers:

- install, webhook → VM → PR, follow-ups, stop;
- keepalive, stop/resume, idle, deadline, lost or deleted sandboxes;
- a network partition with reconnect;
- the HTTP integration, label enrichment and multi-environment routing;
- concurrency and the sweeper.

## Layout

| Path | What |
|---|---|
| `packages/core` | Domain events, the `Integration` seam, the VM protocol, crypto, git pkt-line, settings |
| `packages/integration-linear` | Linear Agents API (webhooks, activities, OAuth install) |
| `packages/integration-http` | Generic signed HTTP/JSON integration |
| `packages/github` | GitHub App (WebCrypto JWT, installation and user tokens, PRs) |
| `packages/runner` | In-sandbox runner (`AgentRunner` seam + Claude Agent SDK, git, control channel) and its sandbox layout |
| `environments/` | One folder per repo/monorepo (Boat snapshot: setup commands, optionally on a saved snapshot) + router |
| `apps/control-plane` | Worker, SessionDO/TenantDO/RegistryDO, git + LLM proxies, settings pages |
| `apps/fakes` | Local fakes for Linear, GitHub (real git via `git http-backend`), Anthropic |

## Extending

- **New app (Slack, Jira…):** implement `Integration` from `@sortie/core` as a Layer,
  then add one line to `apps/control-plane/src/Integrations.ts`.
- **New environment / monorepo:** copy `environments/sample/`. Give `agentSnapshot`
  its setup commands (and `from` to start on a snapshot saved elsewhere), a
  sandbox size, the repo, workdir, `setupCommands` and `match` rules, then
  register it in `environments/index.ts`.
- **Different agent (e.g. opencode):** provide another `AgentRunner` layer in
  `packages/runner`.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design.
