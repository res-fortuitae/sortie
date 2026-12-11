# Alchemy v2 Cloudflare Tunnel research

Verified 2026-12-06. Research only: no deployment, SSH, host inspection, secret creation, or environment/state/profile file reads. In particular, `.env.prod` was not opened. Examples below are proposed configuration shapes, not deployed or runtime-tested code.

## Conclusion

The installed `alchemy` and `@alchemy.run/cloudflare` are both **2.0.0-beta.87**. This version supports creating a remotely managed Cloudflare Tunnel, managing its ingress configuration, creating its public DNS record, retrieving a redacted connector token, and optionally adding Access applications/policies/service tokens. It does **not** install or manage a connector service on an existing OCI VM through those Tunnel resources. Use an explicit DNS resource; the v1 guide's automatic DNS behavior does not apply. [Project manifest](../../package.json), [installed package manifest](../../node_modules/@alchemy.run/cloudflare/package.json), [pinned npm metadata](https://registry.npmjs.org/@alchemy.run/cloudflare/2.0.0-beta.87), [installed Tunnel source](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Tunnel.ts)

Recommended shape for the existing Board proposal: remotely managed tunnel → one public machine hostname → `http://127.0.0.1:4200` on OCI. The bridge must enforce permitted paths and its existing application authentication; keep the inspector on its separate private listener. Account, zone, hostname, actual VM OS, and connector installation remain deployment inputs, not facts verified here. [Existing network proposal](board-hosting-network.md)

## Version boundary and verified exports

The current [Alchemy tunnel guide](https://alchemy.run/cloudflare/networking/tunnel/) describes v2 Effects. The [legacy v1 guide](https://v1.alchemy.run/guides/cloudflare-tunnel/) uses `import { Tunnel } from "alchemy/cloudflare"`, `await Tunnel(...)`, `token.unencrypted`, and automatic ingress-hostname DNS creation. Do not transfer that API to this repository.

Inspection of beta.87's actual package exports, namespace indexes, and provider registration confirms:

| Concern | Pinned v2 API / behavior |
| --- | --- |
| Provider imports | `import * as Cloudflare from "@alchemy.run/cloudflare"`; subpaths `@alchemy.run/cloudflare/Tunnel`, `/DNS`, and `/Access` also exist |
| Stack integration | Existing `Alchemy.Stack(..., { providers: ...Cloudflare.providers(), state: Alchemy.localState() }, Effect.gen(...))` already supplies Cloudflare providers |
| Tunnel creation | `yield* Cloudflare.Tunnel.Tunnel("Id", props?)` |
| Independent routing document | `yield* Cloudflare.Tunnel.Configuration("Id", { tunnelId, ingress, originRequest?, catchAllService? })` |
| Public DNS | `yield* Cloudflare.DNS.Record("Id", { zoneId, name, type: "CNAME", content, proxied: true })` |
| Existing tunnel reference | `Cloudflare.Tunnel.Tunnel.lookup({ tunnelId })` or `.lookup({ name })`; unmanaged lookup, not ownership transfer |
| Private routing | `Tunnel.HostnameRoute`, `Tunnel.Route`, `Tunnel.VirtualNetwork`; these are distinct from publishing public DNS |
| Runtime Worker tunnel clients | `Tunnel.ReadTunnel`, `WriteTunnel`, `ReadWriteTunnel`; unnecessary for a static OCI connector and provision additional scoped API tokens |
| Optional Access | `Access.Application`, `Access.Policy`, `Access.ServiceToken` |

Sources: [root exports](../../node_modules/@alchemy.run/cloudflare/src/index.ts), [Tunnel exports](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/index.ts), [Access exports](../../node_modules/@alchemy.run/cloudflare/src/Access/index.ts), [registered providers](../../node_modules/@alchemy.run/cloudflare/src/Providers.ts), [existing stack](../../alchemy.run.ts).

The current guide's core resource names match beta.87. However, its plain template string for the CNAME target is unsafe with this version's deferred resource outputs. Use `Output.interpolate` as below; the pinned `Output` implementation explicitly throws on JavaScript coercion. Likewise, `token` is an `Output<Redacted<string>>` during stack construction: resolve/map it before handing it to an external secret destination; directly calling `Redacted.value(tunnel.token)` there is not a complete delivery mechanism. [Pinned Output implementation](../../node_modules/alchemy/src/Output.ts), [resource types](../../node_modules/alchemy/src/Resource.ts), [Tunnel lookup example using Output.interpolate](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Tunnel.ts)

## Concrete supported configuration

Inside the existing stack's `Effect.gen`, with a real owned zone ID and chosen hostname supplied by the eventual implementation:

```ts
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Output from "alchemy/Output";

// Example inputs only. Do not create/adopt/delete the DNS zone just to add a record.
const zoneId = "<existing Cloudflare zone ID>";
const hostname = "board-ingress.example.com";

const tunnel = yield* Cloudflare.Tunnel.Tunnel("BoardTunnel", {
  configSrc: "cloudflare",
});

yield* Cloudflare.Tunnel.Configuration("BoardTunnelIngress", {
  tunnelId: tunnel.tunnelId,
  ingress: [
    { hostname, service: "http://127.0.0.1:4200" },
  ],
  catchAllService: "http_status:404",
});

yield* Cloudflare.DNS.Record("BoardTunnelDns", {
  zoneId,
  name: hostname,
  type: "CNAME",
  content: Output.interpolate`${tunnel.tunnelId}.cfargotunnel.com`,
  proxied: true,
});
```

The hostname must belong to a domain on Cloudflare. The CNAME target is the tunnel UUID plus `.cfargotunnel.com`, with Cloudflare proxying enabled. Leave the DNS TTL at its automatic default. Ingress configuration and DNS are separate resources; the tunnel implementation contains no automatic DNS creation or cleanup. Configuration alone does not publish a hostname, and DNS alone does not start the connector. [Pinned DNS props/provider](../../node_modules/@alchemy.run/cloudflare/src/DNS/Record.ts), [Cloudflare publishing instructions](https://developers.cloudflare.com/tunnel/get-started/)

`TunnelProps` in beta.87 accepts exactly these top-level fields: `name?: string`, `tunnelSecret?: Redacted<string>`, `configSrc?: "cloudflare" | "local"`, `ingress?: Tunnel.IngressRule[]`, `originRequest?: Tunnel.OriginRequestConfig`, `adopt?: boolean`. Default configuration source is `cloudflare`; omit the secret to let Cloudflare generate it. Outputs include `tunnelId`, `tunnelName`, `accountId`, `accountTag`, timestamps, `configSrc`, and redacted `token`. There is no VM address, SSH, installation, `access`, DNS, or connector-service option in these props. [Pinned Tunnel types](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Tunnel.ts)

Use **one owner** for the routing document: either `Tunnel.ingress` or the separate `Configuration`, not both. Inline ingress requires an explicit final catch-all. `Configuration` filters rules with neither hostname nor path, then appends exactly one final catch-all using `catchAllService` (default `http_status:404`). Its `OriginRequest` type reuses the SDK's fuller configuration shape, whereas inline Tunnel origin options are separately enumerated. `configSrc: "local"` skips inline remote configuration and needs a host-side configuration/credential workflow; it offers no advantage for this proposal. [Pinned Configuration implementation](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Configuration.ts), [pinned Tunnel writeConfiguration](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Tunnel.ts)

The example forwards all paths for this machine hostname. It relies on the bridge to reject everything except its intended callbacks, MCP, and enabled webhook routes; the catch-all handles unmatched ingress rules, not application authorization. No inspector service should be included. [Board network proposal](board-hosting-network.md)

## Credentials, new secrets, and state

Distinguish three credentials:

1. **Provisioner credentials:** Cloudflare API token/OAuth used by Alchemy, plus account ID. The pinned auth provider supports `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, or stored profiles; a global-key/email fallback also exists. Required capabilities include account Tunnel write/read operations and DNS write/read on the selected zone. The API accepts Tunnel Write or the newer connector write permissions for tunnel operations; verify the actual token's scopes before provisioning. Account ID and zone ID are identifiers, not connector credentials. [Pinned auth provider](../../node_modules/@alchemy.run/cloudflare/src/Auth/AuthProvider.ts), [Alchemy setup](https://alchemy.run/cloudflare/setup/), [Cloudflare setup permissions](https://developers.cloudflare.com/tunnel/get-started/)
2. **Connector token:** returned by `getTunnelCloudflaredToken` and wrapped in `Redacted.make` by Alchemy. An OCI connector only needs this token to join a remotely managed tunnel; it does not need the provisioner's API token or interactive `cloudflared tunnel login`. Anyone holding it can run a connector for that tunnel. Optional `tunnelSecret` is underlying base64 secret material of at least 32 bytes, not the full connector token. [Pinned Tunnel source](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Tunnel.ts), [Cloudflare tunnel permissions](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/remote-tunnel-permissions/)
3. **Optional Access client secret:** separate from both of the above; machine HTTP callers send it with the Access client ID. [Pinned ServiceToken source](../../node_modules/@alchemy.run/cloudflare/src/Access/ServiceToken.ts)

**User requirement:** every NEW persistent secret must eventually also be recorded in `.env.prod`. That includes a newly generated connector token, any explicitly supplied tunnel secret, any new provisioning API token, and an optional Access client secret. Existing Alchemy state or profile storage alone does not satisfy that requirement. The implementation needs a deliberate secret capture/update path that avoids logging values and preserves the rest of `.env.prod`; this research neither reads nor changes that file. Suggested connector variable name: `BOARD_CLOUDFLARE_TUNNEL_TOKEN` (a project convention to introduce, not an Alchemy-required name).

The existing stack uses `Alchemy.localState()`. In beta.87, local state is JSON under the configured Alchemy directory's `state/<stack>/<stage>/` (default `.alchemy/state/...`). `StateEncoding.encodeState` unwraps `Redacted` into an object with `__redacted__` containing its actual value; `LocalState` writes that JSON without encryption. Thus the connector token, explicit tunnel secret in resource props, and Access secret outputs may persist as readable state. Protect and back up state as secret-bearing data; do not commit or print it. `Redacted` suppresses normal display, not storage access. This conclusion comes from library source, without reading existing state. [Pinned LocalState](../../node_modules/alchemy/src/State/LocalState.ts), [StateEncoding](../../node_modules/alchemy/src/State/StateEncoding.ts), [directory default](../../node_modules/alchemy/src/AlchemyContext.ts)

## Existing OCI ARM64 host: connector boundary

No OCI host was inspected, so Linux distribution, package manager, existing systemd service, and installed version remain unknown. Cloudflare publishes Linux ARM64 native binaries, `.deb`, and `.rpm` packages. Use the host's distribution package route or the official [`cloudflared-linux-arm64` release asset](https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64); do not install an amd64 build. Debian/Ubuntu repository setup and RHEL-style setup are documented separately by Cloudflare. [Official downloads](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/), [official package repositories](https://pkg.cloudflare.com/index.html)

For a later authorized host setup:

1. Establish OS/architecture and whether a connector service already exists; choose and record a supported connector release. Install via the matching official package/release route.
2. Deliver only this tunnel's connector token into a restricted host-side token file. A systemd service can run `cloudflared tunnel run --token-file /etc/cloudflared/board-tunnel.token`; `--token-file` requires cloudflared 2025.4.0 or later. Use the actual installed binary path. Cloudflare also documents `sudo cloudflared service install <TOKEN>`, but that embeds/passes secret material; a managed token-file service avoids putting the token directly into command text. Preserve any existing connector service rather than overwriting it accidentally. [Run parameters and Linux service](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/run-parameters/)
3. Keep the bridge bound to loopback, with cloudflared on the same host/network namespace. Allow outbound port 7844 UDP (QUIC) and/or TCP (HTTP/2), plus required DNS and installation/API HTTPS egress. No inbound web port is required by Tunnel. [Cloudflare firewall configuration](https://developers.cloudflare.com/tunnel/configuration/)
4. Verify service health, tunnel connection, public routing, rejection of unintended paths, and application authentication. Alchemy resource success alone does not establish connector health.

These are deployment responsibilities outside the inspected Cloudflare Tunnel provider; no commands above were run on OCI.

## Lifecycle and deletion

- **Create/reconcile:** the provider observes by saved ID, falls back to finding a live tunnel by name, creates if missing, optionally PUTs inline configuration, then fetches the token. Its reconcile path can find and reuse a name match before reaching the create/adopt fallback; do not rely on `adopt: false` as a hard ownership boundary for matching names. Generated unique names reduce collisions. [Tunnel reconcile](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Tunnel.ts)
- **Replacement:** changing explicit `name`, `tunnelSecret`, `configSrc`, or owning account causes replacement. Inline ingress changes reconcile on the existing tunnel. Configuration's tunnel ID change causes replacement; otherwise ingress changes PUT the routing document. Moving DNS to a replacement tunnel does not deliver its new token to OCI automatically. [Tunnel diff](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Tunnel.ts), [Configuration provider](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Configuration.ts)
- **Rotation:** Cloudflare supports rotating the connector secret/token in place, but changing Alchemy's `tunnelSecret` prop replaces the resource in beta.87. Out-of-band rotation requires updating the host token file/service and `.env.prod`, and reconciling any explicitly configured secret. Do not infer in-place rotation from the underlying API. [Pinned diff](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Tunnel.ts), [Cloudflare rotation](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/remote-tunnel-permissions/)
- **Configuration removal:** there is no configuration DELETE endpoint; the provider PUTs a catch-all-only 404 configuration and catches all errors from that attempt. Removal success is therefore not proof the remote configuration was cleared. [Configuration delete](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Configuration.ts)
- **Tunnel deletion:** skips already deleted/missing tunnels, otherwise calls the API with bounded retries (3-second spacing, 10 recurrences), surfacing persistent errors. It does not stop the host process or forcibly disconnect clients. Cloudflare requires no active connections before deletion; stop the connector before destroy/replacement that deletes the old tunnel. [Tunnel delete](../../node_modules/@alchemy.run/cloudflare/src/Tunnel/Tunnel.ts), [Cloudflare delete API](https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/methods/delete/)
- **DNS deletion:** its own Record provider deletes its managed record and tolerates not-found. Tunnel deletion does not clean up arbitrary records pointing at it. Retain references between resources so Alchemy can order their lifecycle; host service stop remains separately managed. [DNS delete](../../node_modules/@alchemy.run/cloudflare/src/DNS/Record.ts)
- **Lookup:** an unmanaged tunnel lookup never creates/updates/deletes that tunnel. A managed Configuration or Record attached to it still has its own destructive lifecycle. [Resource lookup contract](../../node_modules/alchemy/src/Resource.ts)

## Access support and integration cost

Access is supported in the pinned version, as a separate resource configuration rather than a Tunnel prop. A supported shape inside the stack is:

```ts
const client = yield* Cloudflare.Access.ServiceToken("BoardCaller", {});
yield* Cloudflare.Access.Application("BoardMachineAccess", {
  type: "self_hosted",
  domain: hostname,
  policies: [{
    decision: "non_identity", // Service Auth
    include: [{ serviceToken: client.serviceTokenId }],
  }],
});
```

The pinned Application supports inline policies; Policy supports the `serviceToken` shorthand and `non_identity` decision. ServiceToken exposes `clientId` and optional redacted `clientSecret`, returned only on creation/rotation and preserved in state; incrementing `clientSecretVersion` rotates it. This is source-verified syntax, not an applied Access configuration. [Application props](../../node_modules/@alchemy.run/cloudflare/src/Access/Application.ts), [policy types/normalization](../../node_modules/@alchemy.run/cloudflare/src/Access/Policy.ts), [ServiceToken](../../node_modules/@alchemy.run/cloudflare/src/Access/ServiceToken.ts)

Callers must send both `CF-Access-Client-Id` and `CF-Access-Client-Secret`; Service Auth avoids requiring interactive identity-provider login. Maintain the existing MCP `Authorization` bearer separately. Third-party webhooks may need a separate hostname/policy if they cannot supply these headers. [Cloudflare service-token authentication](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)

The existing Board network research identifies missing Access-header injection in Sortie's callback sender and MCP proxy. Enabling Access before implementing those changes would block them. Keep application signatures, task/claim validation, and provider webhook verification even if Access is later added. [Existing integration analysis](board-hosting-network.md), [callback sender](../../packages/integration-http/src/Callback.ts), [MCP proxy](../../packages/mcp-proxy/src/McpProxy.ts)

## Evidence and remaining gaps

Pinned installed source was the authority for version-specific behavior; current official docs and Cloudflare APIs supplied platform context. npm metadata supplies no `gitHead` for this package version, so this note does not invent a release commit or equate GitHub `main` with beta.87. Exact published [beta.87 tarball](https://registry.npmjs.org/@alchemy.run/cloudflare/-/cloudflare-2.0.0-beta.87.tgz) is available for reproduction; its npm SHA-1 is `3505614befacca80245dc32cf2f2556198656912`. [Official source repository](https://github.com/alchemy-run/alchemy/tree/main/packages/cloudflare/src/Tunnel)

Installed source SHA-256 fingerprints:

```text
Tunnel/Tunnel.ts        f7702017aa2649a1b04256d561583d63cd1b516ba4ce1c2a90e0775b1766fa48
Tunnel/Configuration.ts ff959b9c3622a07d2401a8cb9c92b30af26a0e0111af040dc9f05c94f0addea6
DNS/Record.ts           bff3a64dc72238ca94a8e842370269294f7e9a06fe182ac74383cc7310acc23e
```

Remaining implementation decisions: owned account/zone/hostname, staging and destroy ownership, host OS/install/service management, secret delivery and `.env.prod` updates, connector stop/restart around replacement, and whether to add Access after client-header support. No upgrade is required for the Tunnel/Configuration/DNS APIs researched here. No claim is made that all current documentation or newer Cloudflare features are available in beta.87; only the specific installed exports and behavior above were verified.
