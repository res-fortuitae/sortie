# linear-coding-agent

On-demand coding agent. Delegate (or @mention) the agent on a Linear issue. Every
session boots a fresh AWS Lambda MicroVM running the Claude Agent SDK on your repo.
Progress streams back into Linear, and the result lands as a GitHub PR.

- **Control plane:** Cloudflare Workers, Queues and Durable Objects.
- **Infrastructure:** 100% Alchemy v2 (Effect).
- **Code:** a Bun workspace in strict TypeScript.

> **Local only for now.** `alchemy dev` runs the Worker and DOs in workerd and the
> MicroVMs in the Floci emulator (Docker/OrbStack). Linear, GitHub and Anthropic
> are faked by `apps/fakes`. Nothing is deployed.

## Quickstart

```sh
bun install
cp .env.example .env            # then paste a PKCS#8 key into GITHUB_APP_PRIVATE_KEY (see comments)
bun run fakes                   # fake Linear :4101, GitHub :4102, Anthropic :4103
bun run dev                     # alchemy dev → Worker on http://localhost:1337
```

**Checks:**

```sh
bun run typecheck               # tsc -b + stack
bun test                        # unit tests (fast)
bun run test:e2e                # full local flow: install → webhook → VM → PR → follow-up → stop → cleanup
```

The e2e test strips cloud credentials and isolates `HOME` before it runs `alchemy`.

## Layout

| Path | What |
|---|---|
| `packages/core` | Domain events, the `Integration` seam, the VM protocol, crypto, git pkt-line, settings |
| `packages/integration-linear` | Linear Agents API (webhooks, activities, OAuth install) |
| `packages/integration-http` | Generic signed HTTP/JSON integration |
| `packages/github` | GitHub App (WebCrypto JWT, installation and user tokens, PRs) |
| `packages/runner` | In-VM runner (`AgentRunner` seam + Claude Agent SDK, git, control channel) |
| `environments/` | One folder per container/monorepo (Dockerfile or MicroVM `baseImage` snapshot) + router |
| `apps/control-plane` | Worker, SessionDO/TenantDO/RegistryDO, git + LLM proxies, settings pages |
| `apps/fakes` | Local fakes for Linear, GitHub (real git via `git http-backend`), Anthropic |

## Extending

- **New app (Slack, Jira…):** implement `Integration` from `@lca/core` as a Layer,
  then add one line to `apps/control-plane/src/Integrations.ts`.
- **New environment / monorepo:** copy `environments/sample/`. Set a Dockerfile, or
  set `baseImage` to an existing MicroVM snapshot. Set the repo, workdir,
  `setupCommands` and `match` rules, then register it in `environments/index.ts`
  and `environments/images.ts`.
- **Different agent (e.g. opencode):** provide another `AgentRunner` layer in
  `packages/runner`.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design.
