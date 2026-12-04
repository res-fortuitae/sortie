# Signed HTTP API

1. Keys. The first signs callbacks; list two while rotating.

   ```sh
   openssl rand -hex 32
   # HTTP_API_KEYS=[{"id":"cli","secret":"<hex>"},{"id":"board","secret":"<hex>"}]
   # HTTP_INTEGRATION_SECRET=<hex>      a single key with id "default"
   ```

   Every key speaks for the same owner and can read every `/v1` session.
2. `HTTP_CALLBACK_HOSTS=board.example.com`: the only hosts callbacks and session MCP urls may use. Exact `host` or
   `host:port`, https, no IPs or private names. Empty allows none.
3. `OWNER_HTTP_USER_IDS` (optional) limits `requester.id`.
4. Deploy.

## Signature

Both directions: `x-sortie-timestamp` (epoch **milliseconds**, 5 minutes of skew), `x-sortie-key-id`, and

```
x-sortie-signature: sha256=<hex HMAC-SHA256(secret, 
  "<timestamp>\n<METHOD>\n<path and query>\n<idempotency-key>\n<body>")>
```

`\n` is one newline. `idempotency-key` is the header's value, empty without the header (messages, callbacks); `body` is
the exact bytes sent, empty for none. So a captured create can only repeat itself. `sortie-api.sh` (checked against the server's own verifier; the secret is
briefly in `openssl`'s arguments, so use it on your own machine):

```bash
#!/usr/bin/env bash
# sortie-api.sh METHOD PATH [JSON]   (PATH includes the query)
# Needs SORTIE_URL, SORTIE_KEY_ID, SORTIE_KEY_SECRET; IDEMPOTENCY_KEY for a create.
set -euo pipefail
method=$1 path=$2 body=${3-}
timestamp="$(date +%s)000"
signature=$(printf '%s\n%s\n%s\n%s\n%s' "$timestamp" "$method" "$path" "${IDEMPOTENCY_KEY-}" "$body" |
  openssl dgst -sha256 -hmac "$SORTIE_KEY_SECRET" | sed 's/^.* //')
args=(-sS -X "$method" -H "x-sortie-timestamp: $timestamp" -H "x-sortie-key-id: $SORTIE_KEY_ID"
  -H "x-sortie-signature: sha256=$signature")
if [ -n "$body" ]; then args+=(-H 'content-type: application/json' --data-binary "$body"); fi
if [ -n "${IDEMPOTENCY_KEY-}" ]; then args+=(-H "idempotency-key: $IDEMPOTENCY_KEY"); fi
curl "${args[@]}" "$SORTIE_URL$path"
```

```bash
export SORTIE_URL=https://… SORTIE_KEY_ID=cli SORTIE_KEY_SECRET=…
./sortie-api.sh GET /v1/agents
IDEMPOTENCY_KEY=try-1 ./sortie-api.sh POST /v1/sessions '{"agent":"planner","prompt":"Summarise this repository."}'
./sortie-api.sh GET /v1/sessions/<id>
./sortie-api.sh GET '/v1/sessions/<id>/events?after=0&limit=100'
./sortie-api.sh POST /v1/sessions/<id>/messages '{"text":"Only the API package.","messageId":"m2"}'
./sortie-api.sh POST /v1/sessions/<id>/stop
```

| Create field | |
|---|---|
| `agent`, `prompt` | required. `prompt` is instructions: put only trusted words in it |
| `title`, `repository`, `baseBranch` | `repository` must be the environment's or covered by the agent's `repositories` (`owner/name` or `owner/*`) |
| `requester`, `metadata` | `metadata` is echoed on every event |
| `callback` | `{url, events?}`. `events` narrows progress; `turn_completed` and `session.*` always come |
| `mcp`, `depth` | below |

`idempotency-key` is required to create; `messageId` does the same for messages. Both last 24 hours: repeat with the same
body until it answers (bearers may differ). A `stop` signature works once.

## Client

`@sortie/client` is a private workspace package. This typechecks and runs inside the workspace:

```ts
import { isTerminalStatus, layerSortieClient, SortieClient } from "@sortie/client";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

const layerClient = Layer.unwrap(
  Effect.gen(function* () {
    const baseUrl = yield* Config.String("SORTIE_URL");
    const key = { id: yield* Config.String("SORTIE_KEY_ID"), secret: yield* Config.Redacted("SORTIE_KEY_SECRET") };
    return layerSortieClient({ baseUrl, key });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

const program = Effect.gen(function* () {
  const sortie = yield* SortieClient;
  const { sessionId } = yield* sortie.create("nightly-review-1", { agent: "reviewer", prompt: "Review the last commit." });
  const view = yield* sortie.get(sessionId).pipe(
    Effect.repeat({ schedule: Schedule.spaced("10 seconds"), until: ({ status }) => isTerminalStatus(status) }),
  );
  yield* Console.log(view.handoff);
});

Effect.runPromise(program.pipe(Effect.provide(layerClient)));
```

## Callbacks

One signed `POST` per event, in `seq` order, at least once, 10 second timeout, no redirects. Answer 2xx; 5xx to retry
(`Retry-After` up to an hour); 410 to end deliveries. Use `CallbackReceiver` from `@sortie/client`: it verifies,
decodes and processes each `seq` once. Back `CallbackLog` with your database. Example: [board.md](board.md).

## Per-session MCP credentials

```json
{"mcp":{"board":{"url":"https://board.example.com/mcp","bearer":"<minted for this task>"}}}
```

Allowed only for a server registered with `auth: Session` that the **agent itself lists** (`mcp: { board: {} }`,
as the shipped agents do), else 422 `mcp_server_not_allowed`. `url` is required when the registry has none and forbidden when it
has one. Credentials are sealed, deleted when the session ends, never echoed; a message to an ended session brings new ones.

The MCP server receives `x-sortie-depth` (one more than the session's). When an agent asks it for another
session, pass that value as `depth`: past `HTTP_MAX_DEPTH` the request is refused.
