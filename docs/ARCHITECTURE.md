# Architecture

Sortie runs on-demand coding agents. A human starts a session from any
integration, for example by delegating or @mentioning the agent on a Linear issue. Every session gets a fresh AWS Lambda MicroVM running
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
| `packages/core` (`@sortie/core`) | Domain events, `Integration` seam, VM wire `Protocol`, `Crypto`, `PktLine`, `Settings`. Pure, no platform deps. |
| `packages/integration-linear` | Linear Agents API integration (webhook verify/decode, issue-label lookup, activities reporter, OAuth install). GraphQL documents, variables and webhook fields are contract-tested against Linear's published schema (`test/fixtures/linear-schema.graphql`). |
| `packages/integration-http` | Generic signed HTTP/JSON integration (proves the seam; used by tests/scripts). |
| `packages/github` | GitHub App: JWT (WebCrypto RS256, PKCS#8), installation tokens, user OAuth, PRs. |
| `packages/runner` | In-VM runner: HTTP `/start`, control WebSocket client, Claude Agent SDK loop, git commit/push. Exposes a helper to declare an environment's MicroVM image. |
| `environments` (`@sortie/environments`) | One file per environment (Dockerfile or `baseImage` snapshot) + registry and router. |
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
- **Unreachable is not lost.** A VM whose `GetMicrovm` still says RUNNING is
  declared lost only when all of these hold:
  - keepalives have failed 3 times in a row;
  - the failures span at least `min(2 min, ¾ idle)`;
  - no runner frame has arrived since the failures began.

  A live runner is always heard from sooner than that, and a lost VM is still
  reported before idle would reap it. TERMINATED,
  FAILED or SUSPENDED states are handled immediately (fail, or ResumeMicrovm).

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
- Reference implementation of the Worker→DO→MicroVM pattern: the Alchemy repo
  clone, `examples/cloudflare-microvm-shell`, at
  `/private/tmp/claude-501/-Users-stvya--t3-scratch-2026-11-17-i-want-you-to-make-78ad16be/1b7009bd-42d0-4be0-8a61-f63cb10c69b4/scratchpad/repo`.
  Its other examples, under `examples/cloudflare-*`, and its docs, under
  `website/src/content/docs`, are in the same clone.

## Local end-to-end test

`bun run test:e2e` (`test/e2e.test.ts`) is skipped by a plain `bun test`. It
starts the fakes in-process and spawns `alchemy dev --stage e2e` with a
credential-free environment: AWS and Cloudflare variables removed,
`HOME=.e2e-home`, AWS config files set to `/dev/null`. The env file sets
`SESSION_IDLE_SECONDS=90`, `SESSION_MAX_SECONDS=130` and
`SESSION_KEEPALIVE_SECONDS=10`. Steps:

1. Dev identity: workerd + Floci only, and a warning-free VM bundle. An orphan
   VM and a VM with a 30s AWS-side cap are started directly on Floci.
2. Linear OAuth install through the fake, plus the workspace Anthropic key.
3. `created` webhook (answered in <1s):
   - acknowledge thought, VM boot, clone through the git proxy;
   - Claude Code through the LLM proxy (the workspace key is injected);
   - push, PR, response and session link.
4. VM process tree: node (PID 1) → tini → runner, with no zombies.
5. Git policy probed from inside the VM with the session's own bearer:
   `! [remote rejected]` for `main` and for deletes; other repos refused.
6. `prompted`: a second turn in the same VM, one PR.
7. Keepalive pings. A Floci `SuspendMicrovm` is auto-resumed by the next ping.
   A prompt for a suspended VM triggers an explicit `ResumeMicrovm`, and the
   turn completes.
8. `stop`: exactly one "Stopped." response, VM terminated, registry empty.
9. Idle: fires on schedule despite keepalives. A later prompt re-provisions
   on the same branch.
10. VM lost (`docker kill`): keepalives fail past the lost window → "Lost contact…",
    failed, slot and registry freed. A prompt re-provisions and pushes.
11. Platform termination (Floci `TerminateMicrovm`, as at the AWS hard cap):
    TERMINATED is seen at the next keepalive and the session fails at once.
12. Network partition mid-turn (`docker network disconnect`):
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
    time-limit error → VM reaped.
16. Multi-environment routing: team `DOCS` or `env:docs` → `docs` (its own
    image, `acme/docs` seeded via `POST /__fake/repos`, setup command); ENG →
    `sample`.
17. Per-tenant concurrency: a 4th parallel session is refused, and the slots
    come back.
18. The cron sweeper (triggered with workerd's
    `POST /cdn-cgi/local/scheduled?cron=…`) reaps the orphan VM, and Floci has
    terminated the capped VM at its `maximumDurationInSeconds`.

It ends with `alchemy destroy --stage e2e` (local state + Floci only) and
removes the `floci-microvm-*` containers. Ports 1337 and 4101–4103 must be
free.
