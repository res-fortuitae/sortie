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
- **`/llm`**: `api_key` agents only, `/v1/messages` only, metered against the session's budget.
- **`/admin`**: the owner's Claude token and its cooldown. Installing an app needs the same password. `/settings` and `/integrations/…`: GitHub linking, app
  installs, and API keys for `api_key` agents.

## Session (`packages/session`)

`Machine.ts` holds every decision as pure functions; `Engine.ts` commits them and performs the effects
the record owes, from the request or from the alarm. A crash at any point resumes from the record.
Outbound events are appended with a gapless `seq` and delivered in order, at least once, by the
integration's `deliver`. A VM is deleted only once its work is pushed, rescued or given up at its
deadline; deletions are verified. A second start in the same thread steers a running agent, or runs
an ended session again. The sweeper (every 5 minutes) deletes what a session lost track of.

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
