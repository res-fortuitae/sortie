# Architecture

One request runs as one session: one named agent, one branch, one VM at a time, deleted after use.

```
Slack, GitHub, Linear ─ /hooks/<app> ─▶ Worker ─▶ Queue ─▶ SessionDO ─▶ Boat VM (runner, Claude)
Board's listener ────── /v1 ──────────▶ Worker ───────────▶ SessionDO ◀─ WebSocket ─┘
VM ── /git /mcp /llm /rescue (session bearer) ─▶ Worker ─▶ GitHub, MCP servers, Anthropic, R2
```

## Edge (`apps/control-plane`)

- **Webhooks**: `respond` (challenges) → `decode` (signature, allowlist) → a durable claim on the
  signed body and the app's delivery id → queue → `acknowledge` → empty `200`. A claim is released
  when queueing fails (`503`), and lapses after a minute if its Worker died. An event too large for the
  queue waits in the owner's object. The queue retries with backoff for a quarter of an hour; then the
  dead-letter consumer tells the thread and releases the claim. Failed signature `401`,
  malformed `400`, a lookup that failed `503`.
- **PendingStarts**: what was accepted but does not exist yet. A message that overtakes its start is
  retried by the queue; one to no session is dropped quietly. It is also Slack's claim on a thread.
- **`/v1`**: HMAC over timestamp, method, path, query, idempotency key and body. Create is idempotent by key, messages
  by `messageId`. `depth` counts the sessions between a person and this one (`HTTP_MAX_DEPTH`).
- **`/mcp/<session>/<server>`**: the VM holds only its session bearer. Tools are filtered per server
  and agent, every `tools/call` is recorded in the session's event log (server, tool, decision).
  Per-session credentials are sealed, and deleted when the session ends; a follow-up may bring new ones.
- **`/git/…`**: only the session's repository, only its branch, no deletes.
- **`/rescue`**: work that could not be pushed, in R2 for 30 days, behind signed links.
- **`/llm`**: `api_key` agents only, `/v1/messages` only, metered against the session's budget at list prices; an unlisted model
  counts as the dearest.
- **`/admin`**: the owner's Claude token and its cooldown. Installing an app needs the same password. `/settings` and `/integrations/…`: GitHub linking, app
  installs, and API keys for `api_key` agents.

## Session (`packages/session`)

`Machine.ts` (`machine/`) holds every decision as pure functions; `Engine.ts` (`engine/`) commits them and performs the effects
the record owes, from the request or from the alarm. A crash at any point resumes from the record.
Outbound events are appended with a gapless `seq` and delivered in order, at least once, by the
integration's `deliver`. A VM is deleted only once its work is pushed, rescued or given up at its
deadline; deletions are verified. A second start in the same thread steers a running agent, or runs
an ended session again. The sweeper (every 5 minutes) deletes what a session lost track of.

### What can be lost

Work leaves the VM only through the runner: a checkpoint push (every `checkpointSeconds`, 5 minutes unless the agent says otherwise),
the push at the end of a turn, or a rescue upload when that push is refused for good. A VM that Boat still has is deleted with unsaved work when

- **a stop gets no answer**: a user's stop, or the turn's, session's, budget's or rate limit's. 60 seconds after it, extended by 60
  seconds for each push the runner starts, to at most 5 minutes after the stop;
- **the runner is silent**: 2 minutes without a frame, then 1 more after Boat says the VM is there;
- **the work is at risk** (neither pushed nor stored): kept until the session's deadline and the stop after it, unless the owner stops
  it again, or sends a message once the runner is dead;
- **the runner reports that it failed** before anything was said about the open turn's work.

In the first two cases what is lost is everything since the last push or checkpoint: up to one `checkpointSeconds` and the checkpoint's own
duration. It is more when checkpoints were skipped (git was busy, the network failed) or stopped (one was refused for good): then back to the
last one that was pushed. A checkpoint never holds ignored files, stashes, other branches or nested repositories. An ending that loses an open
turn or work at risk says so (`work_at_risk`).

There is no rescue over Boat exec. The runner's bundle command lives in the process that has just failed to answer; a second one would race it for the
git lock, needs the bearer that the same commit revokes, and has to be polled, so every ending would gain a state between "over" and "deleted".
A silent VM is mostly one that cannot reach the Worker, and then cannot upload either.

## Claude

Agents run on the owner's subscription: the token is sealed in the owner's Durable Object and travels
only in the runner's start request. `api_key` agents go through `/llm` instead. A usage limit is a
cooldown of the credential: every session waits for it.

## Untrusted text

Only what an allowlisted person wrote is an instruction. Issue bodies, threads and Linear's
`promptContext` travel as `Task.context` and reach Claude in one delimited block nothing can close.

## Tests

- Packages: layers with in-memory implementations and `TestClock`.
- Contracts: GitHub's OpenAPI description, Linear's schema and SDK, the Anthropic SDK, Slack's manifest.
- `test/integration`: the whole system in one process, and the bundled Worker in workerd.
- `test/e2e.test.ts`: `alchemy dev` with real Boat VMs (`E2E=1`); needs accounts.
