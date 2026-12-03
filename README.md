# sortie

On-demand coding agents, started from whichever app your team already uses. Every
session boots a fresh [Boat](https://boat.dev) sandbox running the Claude Agent SDK on your repo.
Progress streams back to the app that started the session, and the result lands as a GitHub PR.

Agents are named and declared in `agents/`. They are started from **Linear** (delegate, mention or an
`agent:<name>` label), **GitHub** (`/sortie <agent> …` or a label), **Slack** (`@sortie <agent> …`) or
the signed **HTTP API** (`/v1`), and only by their owner. Each is enabled by its settings.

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
bun run fakes                   # fake Linear :4101, GitHub :4102, Anthropic :4103, Slack :4104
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
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#tests)).

`test/integration` runs the whole system in one process (real integrations, engine,
API, MCP proxy and runner, real `git`; in-memory VMs, Claude and Durable Objects;
fakes on loopback), and the Worker bundle in workerd with local bindings. No account needed.

The e2e test strips every cloud credential except Boat's and isolates `HOME` before
it runs `alchemy`. It needs `BOAT_API_KEY`, `E2E_CLAUDE_TOKEN`, a tunnel (`cloudflared`
on PATH, or `E2E_VM_PUBLIC_URL`) and free ports 1337, 4101 and 4102.

## Layout

| Path | What |
|---|---|
| `agents/` | The agents: one directory each, and the MCP servers they may use |
| `environments/` | One folder per repository (Boat snapshot: setup commands, optionally on a saved snapshot) |
| `packages/core` | Domain events, the `Integration` seam, the VM protocol, service seams, settings |
| `packages/session` | The session engine: a pure state machine and the effects it owes |
| `packages/runner` | In-sandbox runner: Claude Agent SDK, git, rescue, control channel |
| `packages/integration-{linear,github,slack,http}` | Triggers and reporting; `http` serves `/v1` |
| `packages/client` | Typed client and callback receiver of `/v1` |
| `packages/mcp-proxy` | MCP servers without credentials in the VM |
| `packages/github` | GitHub App (tokens, pull requests, comments, checks) |
| `packages/testing` | In-memory layers |
| `apps/control-plane` | Worker, SessionDO, TenantDO, git/LLM/MCP proxies, admin and settings pages |
| `apps/fakes` | Local fakes for Linear, GitHub (real git), Slack, Anthropic |

## Extending

- **New agent:** copy a directory of `agents/` and list it in `agents/index.ts`.
- **New app:** implement `Integration` from `@sortie/core` as a Layer, then add one line
  to `apps/control-plane/src/Integrations.ts`.
- **New environment:** copy `environments/sample/` and register it in `environments/index.ts`.
- **Different agent (e.g. opencode):** provide another `AgentRunner` layer in
  `packages/runner`.

See [docs/CONNECTING.md](docs/CONNECTING.md) to deploy and connect it, and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design.
