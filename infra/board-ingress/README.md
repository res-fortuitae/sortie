# Board machine ingress

Separate Alchemy v2 stack for the existing OCI host. It provisions Cloudflare resources only, never the OCI host, Sortie Worker, Boat snapshots, or Board itself. The inspector stays on its private Tailscale listener.

Required process variable names (identifiers are non-secret; no credentials belong in commands):

```text
BOARD_CLOUDFLARE_ACCOUNT_ID
BOARD_CLOUDFLARE_ZONE_ID
BOARD_INGRESS_HOSTNAME
BOARD_WEBHOOK_PROVIDERS
```

`BOARD_WEBHOOK_PROVIDERS` is optional, comma-separated `slack,linear,github`. Only explicitly enabled providers get a route. The other routes are exactly `/sortie` and `/mcp`, forwarding to the OCI machine gateway at `127.0.0.1:4200`; all unmatched requests return 404. Paths/query strings must reach the gateway unchanged for signatures. The gateway must still authenticate each request and reject unrecognized methods/tools. TLS and a tunnel do not authorize work.

Use a Cloudflare profile already selected for this account, or supply `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` through a secure process environment. The stack checks that the resolved account matches the explicit account input. Check the zone belongs to that account and the hostname is unused before deploying. It does not adopt the DNS zone or update Sortie's settings.

## Plan and deploy without reading `.env.prod`

Run from the repository root with an empty explicit Alchemy environment file and Bun automatic dotenv loading disabled. Set the non-secret inputs in the process first. Do not source `.env.prod`, pass it as `--env-file`, or display Alchemy state.

```sh
bun --no-env-file node_modules/alchemy/bin/cli.js deploy --config infra/board-ingress/alchemy.run.ts --stage prod --env-file /dev/null --dry-run
bun --no-env-file node_modules/alchemy/bin/cli.js deploy --config infra/board-ingress/alchemy.run.ts --stage prod --env-file /dev/null
```

The stack refuses other stages and `alchemy dev`. Do not run these commands until the gateway and host provisioning are ready. State lives in the project's secret-bearing `.alchemy` directory; protect and back it up with restrictive permissions. Stack output contains only the public hostname, tunnel UUID, and account ID. Tunnel connector credentials can still exist inside local state; never commit or print it.

## Connector token capture

Token capture is deliberately separate from stack construction: a plan must never append credentials or alter OCI. After successful deployment, supply the public `BOARD_CLOUDFLARE_TUNNEL_ID` from stack output, `BOARD_CLOUDFLARE_ACCOUNT_ID`, and the existing `CLOUDFLARE_API_TOKEN` through a secure process environment. The explicit post-apply command retrieves the connector token from Cloudflare and passes it through a private pipe to the append helper without printing the response or reading local state:

```sh
node infra/board-ingress/capture-connector-token.mjs
```

Optionally set the **path** `BOARD_CONNECTOR_TOKEN_OUTPUT` to save a new mode-0600 private file for OCI delivery; it refuses to overwrite an existing file. `BOARD_SECRET_APPEND_PATH` overrides the append destination for isolated validation; production should leave it unset so the secret goes to root `.env.prod`. These path/ID values are not credentials. Never put the API token on the command line. This command is not automatically chained to deployment because failed/partial deployment must be assessed before credential delivery.

If another authenticated producer already has the token in memory, feed only the token string to the lower-level helper:

```sh
# The authenticated producer supplies the secret on stdin, never an argument.
node infra/board-ingress/append-connector-token.mjs
```

The helper uses a write-only append descriptor for root `.env.prod`, rejects symlinks/hardlinks, sets mode 0600, and never reads existing bytes. It appends `BOARD_CLOUDFLARE_TUNNEL_TOKEN`. Its optional argument is a destination path for isolated verification. The helper is not automatically invoked by deploy and cannot deduplicate variable names without reading the destination. Rotations append a new assignment; environment consumers must use the final assignment. Every other newly created persistent credential must also be captured in `.env.prod` through an equivalent protected append operation.

Deliver this same newly obtained connector token directly to a root-readable OCI file using the secure provisioning path. Do not recover it by reading `.env.prod`; do not copy the broad provisioning token to OCI. Install an official ARM64 `cloudflared` release supporting `--token-file`, and supervise a dedicated service running `cloudflared tunnel run --token-file /etc/cloudflared/board-tunnel.token`. Preserve any existing connector services. No token belongs in process arguments, systemd command text, or logs. Egress must permit DNS and Cloudflare Tunnel TCP or UDP 7844. No inbound web port needs opening.

## Lifecycle

Stable stack/resource IDs preserve the tunnel. Do not rename or destroy it with live sessions: first stop dispatch, drain sessions, stop the OCI connector, then remove the managed DNS/configuration/tunnel as intended. Changing the tunnel name, secret, account, or configuration source can replace it and requires provisioning the new connector token. Alchemy never starts or stops the host connector. A configuration-only delete may reset routing to 404; verify the actual remote behavior after lifecycle changes.

Cloudflare Access is intentionally not enabled: Sortie's current callback/MCP transports do not send Access service-token headers. Adding it requires explicit server-side header injection and tests first. Current HMAC callbacks and task-scoped MCP bearers remain required.

## Validation

```sh
node node_modules/typescript/bin/tsc -p infra/board-ingress/tsconfig.json
bun --no-env-file test infra/board-ingress
```

These validate types, ingress scope, and isolated append behavior; they do not deploy resources or read production credentials. Deployment acceptance must additionally check tunnel health, valid/invalid callback signatures, expired task bearers, rejection of inspector/general Board paths, and stop/restart behavior.

Sources: [Alchemy v2 Tunnel guide](https://alchemy.run/cloudflare/networking/tunnel/), [pinned-version research](../../docs/research/alchemy-cloudflare-tunnel.md), [network design](../../docs/research/board-hosting-network.md).
