# Board hosting and network recommendation

Verified 2026-12-06 against primary docs and Board snapshot `b27a45c8c61410b6c3bdab0553065573606d9255`. Read alongside [Board research](vercel-board.md) and the [existing bridge proposal](../connecting/board.md). This is a design recommendation for one owner, Stvya; no OCI inspection, deployment, or runtime test was performed.

## Recommended layout

Use the existing OCI VM (SSH alias `oci`) for one always-running Board/bridge process, with **Tailscale Serve for the inspector and Cloudflare Tunnel for narrowly scoped machine routes**. Keep OCI public ingress at SSH only. Railway is a reasonable alternative when managed deployment is worth another platform; it does not remove the need to separate UI access, machine authentication, and persistent storage.

1. Bind the inspector to `127.0.0.1:4100`; Serve publishes it at the VM's private `https://<node>.<tailnet>.ts.net`. Tailnet grants should permit only Stvya to reach that HTTPS service. Do not forward this listener through Cloudflare or Funnel.
2. Bind the bridge machine listener to `127.0.0.1:4200`. An outbound `cloudflared` tunnel publishes a stable hostname such as `board-ingress.<owned-domain>`, forwarding to this listener. Permit only `/sortie`, `/mcp`, and explicitly enabled `/api/board/webhooks/<provider>` routes; everything else returns 404. Never mount the inspector or the general Board API here. Tunnel publishing requires a Cloudflare account/domain. [Tunnel setup][cf-setup]
3. The OCI listener calls Sortie's public Worker `/v1` with its signing key. The Worker calls `https://board-ingress.<owned-domain>/sortie` with a Sortie signature. Configure that hostname in `HTTP_CALLBACK_HOSTS` and use it for the bridge's `PUBLIC_URL`. Session VMs call **Sortie's MCP proxy**, which calls this same hostname's `/mcp` using the task-scoped bearer; the VMs need no tailnet membership. Preserve URL paths/query strings used by signatures. [Bridge proposal](../connecting/board.md), [callback sender](../../packages/integration-http/src/Callback.ts), [MCP proxy](../../packages/mcp-proxy/src/McpProxy.ts)
4. Keep callback signature verification, MCP task/claim/expiry checks, webhook-provider signature verification, and `OWNER_ACTORS` enforcement at the application. Network reachability is not permission to create work. The proposed callback receiver uses the first configured Sortie signing key; coordinate rotation. [Bridge proposal](../connecting/board.md)

A **private tailnet URL alone cannot serve the current Worker callback/MCP path**: ordinary Worker `fetch` has no membership or route into this tailnet. A `.ts.net` HTTPS certificate does not make Serve public. Likewise Railway's `.railway.internal` network only joins services inside its project environment. This conclusion follows from the documented network scopes and the current ordinary HTTP clients. [Serve][serve], [Railway private network][railway-private], [callback sender](../../packages/integration-http/src/Callback.ts)

## Tailscale: privacy, HTTPS, and identity

Serve is tailnet-only and obeys tailnet access rules. Enable tailnet HTTPS certificates; the service uses its tailnet DNS name. Serve strips caller-supplied identity headers and adds `Tailscale-User-Login` for user-owned clients. **Tagged clients have no user identity header**; shared-device visitors can have one. Trust these headers only behind the Serve proxy with the application bound to loopback. Local processes remain trusted. [Serve][serve]

Funnel is public internet ingress, not tailnet authentication. It supplies no Serve user identity, requires MagicDNS/HTTPS and the `funnel` node attribute, supports only `443`, `8443`, `10000`, and has non-configurable bandwidth limits. A port cannot simultaneously be private Serve and public Funnel; the last configuration wins. If choosing Funnel instead of Cloudflare, use a different HTTPS port for machine routes and retain their application authentication. Never Funnel the inspector's Serve port. [Funnel][funnel]

No OCI inbound web-port opening is needed for this layout. Tailscale normally works through existing firewalls; outbound TCP `443` supports coordination/DERP fallback. Outbound UDP from the WireGuard source port (default `41641`) to peers and UDP `3478` for STUN improve direct connectivity; restrictive networks can use slower DERP relays. Optional TCP `80` has fallback behavior. [Tailscale firewall][ts-firewall] Cloudflare Tunnel independently needs outbound `7844`: UDP for QUIC or TCP for HTTP/2; blocking both prevents operation. It establishes outbound connections, so public HTTP requests arrive over that established tunnel. Permit DNS and ordinary application HTTPS egress too. [Tunnel architecture][cf-tunnel], [Tunnel firewall][cf-firewall]

## Board inspector authentication is mode-dependent

The existing proposal's `inspector({ board: team })` acts with **the application handle's authority**. Picking profile `me` changes attribution, not visitor authentication. For this single-owner layout, a Stvya-only tailnet access rule is the access boundary; do not claim it maps Tailscale identities into Board actors. [Inspector][inspector]

Current Board also supports `vb serve --tailscale <node>.<tailnet>.ts.net` plus `tailscale serve --bg 4100`. That distinct mode authenticates people as `tailscale:user:<login>` and serves the inspector as the visiting person. It requires loopback-only access, the configured hostname, and no other proxy to that port; unnamed/tagged/Funnel requests need an accepted token. Its default grant allows everyone everything, including `manage`, so narrow grants before sharing. `--allow-host` only permits a proxy hostname and does not authenticate visitors. `vb serve` runs a local backend without sync; it is not a drop-in replacement for the custom bridge. [Board tailnet guide][board-tailnet], [Inspector][inspector]

If later adopting this identity mode, inspect the actual creator actor and revise `OWNER_ACTORS`; `board:client:me` from the embedded inspector is not the tailnet identity. [Board tailnet guide][board-tailnet]

## Cloudflare Access and machine clients

Access can protect machine routes with a **Service Auth** policy and service token. The Worker must send `CF-Access-Client-Id` and `CF-Access-Client-Secret` on every request; browser login redirects are unsuitable for callbacks/MCP. Access also supports a configured single header containing both credentials as JSON. Avoid its example `Authorization` header here because MCP already uses that header for its task bearer. [Service tokens][access]

**This requires implementation work:** the current callback sender has no configured Access headers, and the MCP proxy forwards only selected protocol headers plus its upstream bearer/session context. Adding an Access policy now would block them. Recommended initial setup: public Tunnel machine routes authenticated by the existing application protocol. Optional later hardening: inject separate Access headers in both Worker HTTP paths, keep the Access secret only in Worker secrets, and preserve application checks. Third-party webhooks generally cannot send your Access service token; give them a separate hostname/path policy and retain provider signature checks. [Callback sender](../../packages/integration-http/src/Callback.ts), [MCP proxy](../../packages/mcp-proxy/src/McpProxy.ts), [Service tokens][access]

An alternative with no public machine hostname is **Workers VPC**, currently beta: bind the Worker to a specific private service behind Cloudflare Tunnel and use the binding's `fetch`. This requires Worker transport/configuration changes, including callback URL policy handling; it is not ordinary fetch to a private tailnet address. External platform webhooks still need public ingress. [VPC Services][vpc]

## Persistence, scheduling, and Railway alternative

For a disposable pilot, `local({ dir })` needs persistent SQLite **and adjacent attachments**; back up both off-box. Upstream positions it for development/offline use. Its schedules and sync/watcher retries run in-process and pending timers are lost on restart. The bridge's 30-second reconciliation helps session coordination, but does not repair every Board schedule or sync retry. [Local backend][local], [Bridge proposal](../connecting/board.md)

For longer-lived use, prefer Board's `postgres({ blob })`: apply its schema, install `pg`, provide persistent blob storage, and back up database plus blobs. **Postgres alone does not make scheduling durable**: its default timers are process-local too; restart drops pending work on a normal server. Upstream's Vercel Queues scheduler supplies durable delivery; another deployment needs a compatible durable scheduler or explicitly accepted/repaired restart behavior. [Postgres backend][postgres]

On Railway, put SQLite and attachments on a mounted volume, never the container filesystem. A volume is available at runtime, not build/pre-deploy time. A volume-backed service cannot use replicas and has some redeploy downtime. Alternatively run the bridge against private Postgres plus a persistent blob store. [Volumes][railway-volumes], [Volume limits][railway-volume-limits]

Railway offers a generated public domain and automatic TLS; a custom domain is optional. Its private network helps bridge-to-database traffic, but neither Stvya's laptop nor the external Sortie Worker automatically joins it. Expose only the authenticated machine listener publicly. Keep the inspector on a deliberately configured private access path (for example a Tailscale userspace proxy), or protect a separate UI with application/Access login. Railway public TLS/domain provisioning is not Board visitor authentication. For a one-owner deployment already owning OCI, the loopback + Serve + outbound Tunnel arrangement has fewer hosting-specific adaptations. [Railway public network][railway-public], [Railway private network][railway-private], [Inspector][inspector]

[serve]: https://tailscale.com/docs/features/tailscale-serve
[funnel]: https://tailscale.com/docs/features/tailscale-funnel
[ts-firewall]: https://tailscale.com/docs/reference/faq/firewall-ports
[cf-setup]: https://developers.cloudflare.com/tunnel/get-started/
[cf-tunnel]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/
[cf-firewall]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/
[access]: https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/
[vpc]: https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/
[railway-public]: https://docs.railway.com/networking/public-networking
[railway-private]: https://docs.railway.com/networking/private-networking/how-it-works
[railway-volumes]: https://docs.railway.com/volumes
[railway-volume-limits]: https://docs.railway.com/volumes/reference
[board-tailnet]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/03-guides/08-tailnet.md
[inspector]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/03-guides/02-inspector.md
[local]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/01-board/10-local.md
[postgres]: https://github.com/vercel/board/blob/b27a45c8c61410b6c3bdab0553065573606d9255/packages/board/docs/01-board/12-postgres.md
