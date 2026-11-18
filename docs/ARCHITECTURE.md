# Architecture

An on-demand coding agent. A human delegates or @mentions the agent in Linear (or
any other integration). Every session gets a fresh AWS Lambda MicroVM running
the Claude Agent SDK against the session's repository. Progress streams back
into the source app, and the work lands as a GitHub pull request. Cloudflare
(Workers, Queues, Durable Objects) is the control plane. Everything is
declared with Alchemy v2 (Effect-based) and, for now, runs **only locally**
under `alchemy dev`:

- Worker and DOs run in local workerd.
- MicroVMs run in the Floci emulator on Docker (OrbStack).
- Linear, GitHub and Anthropic are faked by `apps/fakes`.

**Nothing is ever deployed.**

```
Linear ─webhook─▶ Worker /hooks/:integration ── decode+verify (Integration) ── acknowledge (<10s)
                     │                                                         
                     └─▶ Queue ─▶ consumer ─▶ SessionDO(name = sessionKey)
                                               ├─ route → Environment (image, repo, limits)
                                               ├─ TenantDO: concurrency slot, model key, GitHub identity
                                               ├─ RunMicrovm(env.image) → wait RUNNING → CreateAuthToken
                                               ├─ POST https://<vm>/start  (StartRequest)
                                               ◀══ runner dials  ws(s)://<worker>/vm/<sessionKey>/ws
                                               │     RunnerEvent ▲   ▼ ControlCommand
                                               ├─ Reporter (Integration) ← maps RunnerEvents to app activities
                                               ├─ on Pushed → GitHub PR (user token if linked, else bot) → addLink
                                               ├─ alarms: idle (30m) / deadline (4h: Stop → ≤60s grace) / provision timeout → TerminateMicrovm
                                               └─ alarm: keepalive GET https://<vm>/health every 5m (not activity). On failure GetMicrovm decides:
                                                    SUSPENDED → ResumeMicrovm + ping again; TERMINATED/FAILED → fail now; else 3 fails → failed.
                                                    A prompt for a SUSPENDED VM also ResumeMicrovm's it.
Worker /git/<sessionKey>/<owner>/<repo>.git/*  git smart-HTTP proxy (session token → real GitHub token, ref policy)
Worker /llm/<sessionKey>/v1/*                  Anthropic proxy (session token → real API key, budget accounting)
Worker cron */5                                sweeper: ListMicrovms per env image, terminate orphans/overdue
```

## Packages (bun workspaces, strict TS, Effect 4)

| Package | Role |
|---|---|
| `packages/core` (`@lca/core`) | Domain events, `Integration` seam, VM wire `Protocol`, `Crypto`, `PktLine`, `Settings`. Pure, no platform deps. |
| `packages/integration-linear` | Linear Agents API integration (webhook verify/decode, issue-label lookup, activities reporter, OAuth install). GraphQL documents, variables and webhook fields are contract-tested against Linear's published schema (`test/fixtures/linear-schema.graphql`). |
| `packages/integration-http` | Generic signed HTTP/JSON integration (proves the seam; used by tests/scripts). |
| `packages/github` | GitHub App: JWT (WebCrypto RS256, PKCS#8), installation tokens, user OAuth, PRs. |
| `packages/runner` | In-VM runner: HTTP `/start`, control WebSocket client, Claude Agent SDK loop, git commit/push. Exposes a helper to declare an environment's MicroVM image. |
| `environments` (`@lca/environments`) | One file per environment (Dockerfile or `baseImage` snapshot) + registry and router. |
| `apps/control-plane` | Cloudflare Worker, SessionDO, TenantDO, RegistryDO, git/LLM proxies, settings pages. |
| `apps/fakes` | Local fake Linear GraphQL+OAuth, fake GitHub REST+OAuth+git smart-HTTP (real bare repos via `git http-backend`), fake Anthropic Messages API (scripted tool-use, SSE). |

## Key rules

- **Credentials never enter the VM.** The VM only gets a per-session bearer
  (`sessionToken`), used for three things:
  - the control WebSocket;
  - the git proxy (HTTP Basic, username `x-access-token`, password = `sessionToken`);
  - the LLM proxy (`ANTHROPIC_BASE_URL=<worker>/llm/<key>`, `ANTHROPIC_API_KEY=<sessionToken>`).

  The Worker swaps the bearer for the real credential.
- **Git proxy policy:**
  - Only the session's repo is reachable.
  - Pushes may only update `refs/heads/<session branch>`; deletes are refused.
  - Pushes are capped at `Limits.maxPushBytes`.
- **Model credentials:** the user's own key overrides the workspace key, which
  is set by an admin. If neither exists, the agent asks through
  `Reporter.requestAuth` with a signed link to the settings page. Anthropic
  terms forbid claude.ai subscription tokens.
- **PR author:** the user, via a user-to-server token, if they linked GitHub.
  Otherwise the app bot, with the requester added as a `Co-authored-by` trailer.
- **Cleanup has three layers:**
  - the DO terminates the VM when the session ends or on an alarm;
  - the cron sweeper catches orphans;
  - the AWS `maximumDurationInSeconds` hard cap (DO deadline + 120s, so the
    DO's graceful stop always runs first).
- **Integrations are Layers.** Adding Slack means writing one
  `Integration` plus one line in `apps/control-plane/src/Integrations.ts`.

## Effect 4 idioms (match the Alchemy repo)

- Services: `class X extends Context.Service<X, Shape>()("X") {}`. Layers:
  `Layer.effect(X, Effect.gen(...))`.
- Errors: `Data.TaggedError` or `Schema.TaggedErrorClass`.
- Config is yieldable (`yield* Config.String("X")`).
- HTTP clients: `effect/http/HttpClient`, `HttpClientRequest`,
  `FetchHttpClient.layer`.
- Schema: `Schema.Struct`, `Schema.TaggedUnion`, `Schema.decodeUnknownEffect`,
  `Schema.fromJsonString`.
- Reference implementation of the Worker→DO→MicroVM pattern: the Alchemy repo
  clone, `examples/cloudflare-microvm-shell`, at
  `/private/tmp/claude-501/-Users-stvya--t3-scratch-2026-11-17-i-want-you-to-make-78ad16be/1b7009bd-42d0-4be0-8a61-f63cb10c69b4/scratchpad/repo`.
  Its other examples, under `examples/cloudflare-*`, and its docs, under
  `website/src/content/docs`, are in the same clone.

## Local end-to-end test

`bun run test:e2e` (`test/e2e.test.ts`, skipped by plain `bun test`) starts the
fakes in-process, spawns `alchemy dev --stage e2e` with a credential-free
environment (AWS/Cloudflare variables removed, `HOME=.e2e-home`, AWS config
files `/dev/null`) and drives: Linear install + workspace key, `created` →
PR + response + link, the VM process tree (node PID 1 → tini → runner, no
zombies), git-proxy policy probes from inside the VM (`! [remote rejected]`
report-status), `prompted` (same VM), keepalives (`SESSION_KEEPALIVE_SECONDS=10`)
incl. Floci suspend → auto-resume by the next ping and → explicit ResumeMicrovm
on a prompt, `stop`, idle cleanup (`SESSION_IDLE_SECONDS=60`, keepalives do not
reset it), VM lost (`docker kill` → 3 failed keepalives → failed → re-provision),
platform termination (Floci TerminateMicrovm → failed at the next keepalive),
the HTTP integration (auth request → personal key → resume), Linear label
enrichment in the queue consumer (fake `issueLabels`), the hard deadline
(`SESSION_MAX_SECONDS=110` + the fake Anthropic long-turn trigger
`[[fake:long-turn]]`), multi-environment routing (`docs`: team `DOCS` /
`env:docs` → `acme/docs`, seeded with the fake's `POST /__fake/repos`),
per-tenant concurrency and slot release, Floci enforcing a VM's
`maximumDurationInSeconds`, and the cron sweeper reaping an orphan VM (triggered through
workerd's `POST /cdn-cgi/local/scheduled?cron=…`). It ends with
`alchemy destroy --stage e2e` (local state + Floci only) and removes the
`floci-microvm-*` containers. Ports 1337 and 4101–4103 must be free.
