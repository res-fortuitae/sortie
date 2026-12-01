# Architecture

Sortie runs on-demand coding agents. A human starts a session from any
integration, for example by delegating or @mentioning the agent on a Linear
issue. Every session gets a fresh [Boat](https://boat.dev) sandbox (a cloud
VM) running the Claude Agent SDK against the session's repository. Progress
streams back into the source app, and the work lands as a GitHub pull request.
Cloudflare (Workers, Queues, Durable Objects) is the control plane.
Everything is declared with Alchemy v2 (Effect) — `@alchemy.run/cloudflare`
and `@alchemy.run/boat` (built on the `@distilled.cloud/boat-dev` SDK) — and,
for now, runs under `alchemy dev`:

- Worker and DOs run in local workerd.
- Session sandboxes run on Boat, started from per-environment snapshots that
  `alchemy dev` builds. They reach the local Worker through a public tunnel
  (`VM_PUBLIC_URL`).
- Linear, GitHub and Anthropic are faked by `apps/fakes`.

```
Linear ─webhook─▶ Worker /hooks/:integration ── decode+verify (Integration) ── acknowledge (<10s)
                     │                                                         
                     └─▶ Queue ─▶ consumer ─▶ SessionDO(name = sessionKey)
                                               ├─ route → Environment (image, repo, limits)
                                               ├─ TenantDO: concurrency slot, model key, GitHub identity
                                               ├─ CreateSandbox(env.snapshot).create → wait RUNNING → start runner (tini) → host port 8080
                                               ├─ POST https://<port host>/start  (StartRequest, `_port_auth` cookie)
                                               ◀══ runner dials  ws(s)://<worker>/vm/<sessionKey>/ws
                                               │     RunnerEvent ▲   ▼ ControlCommand
                                               ├─ Reporter (Integration) ← maps RunnerEvents to app activities
                                               ├─ on Pushed → GitHub PR (user token if linked, else bot) → addLink
                                               ├─ alarms: idle (30m) / deadline (4h: Stop → ≤60s grace) / provision timeout → delete sandbox
                                               └─ alarm: keepalive GET https://<port host>/health every 5m (not activity). On failure getSandbox decides:
                                                    stopped (SUSPENDED) → resume + ping again; deleted/error (TERMINATED/FAILED) → fail now;
                                                    else 3 fails → failed. A prompt for a stopped sandbox also resumes it.
Worker /git/<sessionKey>/<owner>/<repo>.git/*  git smart-HTTP proxy (session token → real GitHub token, ref policy)
Worker /llm/<sessionKey>/v1/*                  Anthropic proxy (session token → real API key, budget accounting)
Worker cron */5                                sweeper: list sandboxes per env (label sortie.env), delete orphans/overdue
```

## Packages (bun workspaces, strict TS, Effect 4)

| Package | Role |
|---|---|
| `packages/core` (`@sortie/core`) | Domain events, `Integration` seam, VM wire `Protocol`, `Crypto`, `PktLine`, `Settings`. Pure, no platform deps. |
| `packages/integration-linear` | Linear Agents API integration (webhook verify/decode, issue-label lookup, activities reporter, OAuth install). GraphQL documents, variables and webhook fields are contract-tested against Linear's published schema (`test/fixtures/linear-schema.graphql`). |
| `packages/integration-http` | Generic signed HTTP/JSON integration (proves the seam; used by tests/scripts). |
| `packages/github` | GitHub App: JWT (WebCrypto RS256, PKCS#8), installation tokens, user OAuth, PRs. |
| `packages/runner` | In-sandbox runner: HTTP `/start`, control WebSocket client, Claude Agent SDK loop, git commit/push. `main.ts` is its process entry; `Sandbox.ts` holds the sandbox layout, tooling setup commands and start command. |
| `environments` (`@sortie/environments`) | One folder per environment (its `Boat.Snapshot`: setup commands, optionally on a snapshot saved elsewhere) + registry and router. `runner-bundle.ts` bundles the runner into the snapshots at plan time. |
| `apps/control-plane` | Cloudflare Worker, SessionDO, TenantDO, RegistryDO, git/LLM proxies, settings pages. |
| `apps/fakes` | Local fake Linear GraphQL+OAuth, fake GitHub REST+OAuth+git smart-HTTP (real bare repos via `git http-backend`), fake Anthropic Messages API (scripted tool-use, SSE). |

## Key rules

- **Credentials never enter the sandbox.** Sandboxes are created with
  `noEnv` (none of the Boat account's secrets). The sandbox only gets a per-session bearer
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
  - the Boat `autoStop` hard cap (DO deadline + 120s, so the DO's graceful
    stop always runs first).
- **Integrations are Layers.** Adding Slack means writing one
  `Integration` plus one line in `apps/control-plane/src/Integrations.ts`.

## Control channel (runner ⇄ SessionDO)

- **Reliable, exactly-once delivery** (`FrameMeta` in `packages/core/src/Protocol.ts`).
  Frames are the JSON of a `RunnerEvent` / `ControlCommand` plus optional
  `seq` / `ack` fields.
  - Runner events (except `Heartbeat`) are numbered and stay queued until the
    DO acks them; after a reconnect they are resent, and the DO drops any
    `seq` it has already processed (`runnerSeq`, reset per VM).
  - DO commands are numbered and kept in the session's `outbox` until the
    runner acks them; on reconnect the DO resends them, and the runner drops
    any `seq` it already delivered.
- **Liveness.** The DO acks every runner frame. The runner heartbeats every
  `min(20s, idle/6)` (sent in `StartRequest.control`). After 2.5 heartbeats
  without any frame from the DO, it drops the connection (which TCP may not
  have noticed, e.g. during a network partition) and redials with capped,
  jittered backoff. The DO replaces the stale socket ("runner reconnected;
  replacing N stale socket(s); resending M unacknowledged command(s)") and
  flushes any prompts queued while no runner was connected.
- **Unreachable is not lost.** A sandbox whose `getSandbox` still says running is
  declared lost only when all of these hold:
  - keepalives have failed 3 times in a row;
  - the failures span at least `min(2 min, ¾ idle)`;
  - no runner frame has arrived since the failures began.

  A live runner is always heard from sooner than that, and a lost VM is still
  reported before idle would reap it. Deleted, errored or stopped sandboxes
  are handled immediately (fail, or resume).

## Contract tests (wire shapes checked against official specs/SDKs)

| Upstream | Test | Checked against |
|---|---|---|
| GitHub REST | `packages/github/test/openapi.contract.test.ts` | Vendored subset of GitHub's official OpenAPI description (`test/fixtures/github-openapi.subset.json`, regenerated by `scripts/extract-openapi.ts`, pinned `X-GitHub-Api-Version`). Every request `@sortie/github` sends must match a documented operation (method, params, headers, body schema), and the decoders are fed the description's own response examples. |
| GitHub (fake) | `apps/fakes/test/github-openapi.contract.test.ts` | The fake GitHub's REST responses validated against the same description; its OAuth responses against GitHub's documented shapes. |
| Linear GraphQL | `packages/integration-linear/test/schema.contract.test.ts` | Linear's published schema (`test/fixtures/linear-schema.graphql`): our documents validate, our variables coerce, schema-shaped responses decode, every webhook field we read exists with compatible types, and the fake's webhooks emit only schema fields. |
| Linear SDK | `packages/integration-linear/test/sdk.contract.test.ts`, `apps/fakes/test/linear-webhook.types.test.ts` | The official `@linear/sdk` webhook verifier (signature header, HMAC, timestamp window) in both directions, and the SDK's `AgentSessionEventWebhookPayload` type for the fake's payloads. |
| Anthropic | `apps/fakes/test/anthropic-sdk.contract.test.ts` | The official `@anthropic-ai/sdk` drives the fake Messages API. Its stream accumulator must rebuild exactly the non-streamed message, through the control plane's real LLM-proxy header rewrite. |

## Effect 4 idioms (match the Alchemy repo)

- Services: `class X extends Context.Service<X, Shape>()("X") {}`. Layers:
  `Layer.effect(X, Effect.gen(...))`.
- Errors: `Data.TaggedError` or `Schema.TaggedErrorClass`.
- Config is yieldable (`yield* Config.String("X")`).
- HTTP clients: `effect/http/HttpClient`, `HttpClientRequest`,
  `FetchHttpClient.layer`.
- Schema: `Schema.Struct`, `Schema.TaggedUnion`, `Schema.decodeUnknownEffect`,
  `Schema.fromJsonString`.

## Sandboxes (Boat)

- **Snapshots.** Each environment declares two `Boat.Snapshot`s with
  `agentSnapshot(id, { setup, type, from })` (`environments/snapshot.ts`):
  - `<Id>Tooling` runs `agentToolingCommands()` (git, tini, Node ≥ 22, the
    Claude Agent SDK in `/home/user/.sortie/app`) and the environment's own
    setup, on a fresh sandbox or on `from` (a snapshot saved elsewhere, e.g.
    a pre-cloned monorepo);
  - `<Id>Runner` adds the runner bundle at `/home/user/.sortie/app/runner.mjs`.
  The bundle is built at plan time (`RunnerBundleLive`, provided on the
  stack only) and travels in the runner layer's setup commands as
  gzip+base64 chunks with a sha256 check, so only the runner layer is
  rebuilt when the runner changes, and the Worker never bundles the runner.
- **Session sandboxes.** `Boat.CreateSandbox(snapshot)` is bound in the
  Worker and the SessionDO (one scoped Boat key on the Worker host: create,
  read, stop, resume, exec, host ports, delete-own). Each session sandbox is
  created with `noEnv`, the environment's size, `autoStop` = deadline + 120s
  and the labels `sortie.env` / `sortie.session` (alchemy adds
  `alchemy.stack` / `alchemy.stage` / `alchemy.id`).
- **Runner.** Once the sandbox is running, the DO starts
  `exec tini -s -g -- node runner.mjs` as a background command (tini reaps
  orphans) and hosts port 8080 through Boat; the DO talks to it at
  `https://<subdomain>-8080.on.boat.dev` with the port's `_port_auth` token.
- **States.** Boat states map to `PENDING` (init…cloning), `RUNNING` (ready,
  idle, running), `SUSPENDING`/`SUSPENDED` (archiving/archived — a stop saves
  the disk; Boat never stops a sandbox for idleness, only at `autoStop`),
  `FAILED` (error, cancelled) and `TERMINATED` (deleted: 404).
- **Sweeper.** Lists sandboxes by `sortie.env`. Boat refuses to let the
  Worker's key delete sandboxes it did not create (another stage's, or ones
  made by hand); the sweeper logs and skips those.

## End-to-end test

`bun run test:e2e` (`test/e2e.test.ts`) is skipped by a plain `bun test`. It
starts the fakes in-process and spawns `alchemy dev --stage e2e` with an
isolated environment: AWS, Cloudflare and alchemy variables removed,
`HOME=.e2e-home`; only `BOAT_API_KEY` / `BOAT_ORG` pass through. Sandboxes
reach the local Worker through `E2E_VM_PUBLIC_URL` or a `cloudflared` quick
tunnel it starts. The env file sets `SESSION_IDLE_SECONDS=90`,
`SESSION_MAX_SECONDS=130` and `SESSION_KEEPALIVE_SECONDS=10`. Steps:

1. Dev identity: workerd + Boat, and a warning-free runner bundle. An orphan
   sandbox and one with a 60s auto-stop are created directly on Boat (with
   the test's key).
2. Linear OAuth install through the fake, plus the workspace Anthropic key.
3. `created` webhook (answered in <1s):
   - acknowledge thought, sandbox boot, clone through the git proxy;
   - Claude Code through the LLM proxy (the workspace key is injected);
   - push, PR, response and session link.
4. Sandbox process tree: tini → node (runner), with no zombies under tini.
5. Git policy probed from inside the sandbox with the session's own bearer:
   `! [remote rejected]` for `main` and for deletes; other repos refused.
6. `prompted`: a second turn in the same sandbox, one PR.
7. Keepalive pings. A Boat stop is resumed by the next keepalive. A prompt
   for a stopped sandbox triggers an explicit resume, and the turn completes
   (relies on Boat keeping the machine's memory for ~10 minutes after a stop).
8. `stop`: exactly one "Stopped." response, sandbox deleted, registry empty.
9. Idle: fires on schedule despite keepalives. A later prompt re-provisions
   on the same branch.
10. VM lost (the runner killed inside the sandbox): keepalives fail past the
    lost window → "Lost contact…", failed, slot and registry freed. A prompt
    re-provisions and pushes.
11. Sandbox deleted outside the control plane: TERMINATED is seen at the next
    keepalive and the session fails at once.
12. Network partition mid-turn (Boat network policy `deny`, then `open`):
    - the runner detects the silence and redials;
    - the DO replaces the stale socket and resends the prompt sent during
      the outage;
    - the Bash result written into the dead socket is resent and reported
      once; both turns are reported once, with one PR link;
    - keepalive failures do not fail the session.
13. Generic HTTP integration: signed start → auth request → personal key →
    resume → PR → stop.
14. Linear label enrichment in the queue consumer (fake `issueLabels`).
15. Hard deadline with a long turn (`[[fake:long-turn]]`): Stop → push →
    time-limit error → sandbox reaped; Boat's `ttlSeconds` is deadline + 120.
16. Multi-environment routing: team `DOCS` or `env:docs` → `docs` (its own
    snapshot without Bun, `acme/docs` seeded via `POST /__fake/repos`, setup
    command); ENG → `sample`.
17. Per-tenant concurrency: a 4th parallel session is refused, and the slots
    come back.
18. The cron sweeper (triggered with workerd's
    `POST /cdn-cgi/local/scheduled?cron=…`) judges the orphan sandbox and does
    not delete it (not created by the Worker's key); Boat stops the capped
    sandbox at its auto-stop.

It ends by deleting the stage's leftover sandboxes (runtime sandboxes are not
stack resources) and `alchemy destroy --stage e2e` (local state, the stage's
snapshots and its Boat API key). Ports 1337 and 4101–4103 must be free.
