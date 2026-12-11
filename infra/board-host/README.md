# Hosted Board

Board runs on the `oci` SSH host under `sortie-board.service`, as the unprivileged `sortie-board` user.
The private UI is `https://sortie-board.example-tailnet.ts.net/ui`; Tailscale must be connected. It accepts only the
configured owner's verified login. The public Cloudflare Tunnel forwards signed machine traffic only.

The public app name is **Board**. Alex is its internal lead. Mention Board in Slack, send it a DM, or mention/delegate
to Board in Linear. Replies stay in the source conversation. In the private Board UI, create a task in `features`.
There is no default repository. Set `repo=owner/name` on a Board task or include
`repo: owner/name` in an external request to select the repository. Both `res-fortuitae` and `StvyaSharma`
are supported. Feature execution stops at a reviewed PR; it never merges or deploys the feature.

`package-release.py` packages only the runtime source directories, never environment files or Alchemy state.
The deployment root is `/opt/sortie-board/current`. The service manager loads `/etc/sortie-board/runtime.env`;
neither Node nor the application loads a dotenv file. Newly provisioned persistent credentials are also appended
to the repository's `.env.prod` using `append-env.mjs`, which never reads the destination. Alchemy may load the
complete production file for an explicitly authorized Worker deployment; never deploy a partial environment.

The Board database and coordinator database have separate users. Their Postgres container listens only on
127.0.0.1:5438. Application ports 4100 and 4200 are also loopback-only. Existing host services are preserved.

`sortie-board-backup.timer` creates daily age-encrypted database and attachment archives in
`/var/backups/sortie-board`. OCI holds only the public recipient. The private identity is protected in
`~/.local/share/sortie-board/backup-identity` on the operator's machine and captured in `.env.prod`.
An encrypted off-host copy is in `~/.local/share/sortie-board/backups`. Both database dumps were restored
successfully into disposable databases on 2026-12-06. Off-host copying is currently manual; arrange a persistent
off-host destination before relying on this host for irreplaceable work.

Live acceptance on 2026-12-06: Alchemy updated only ControlPlane and the two runner snapshots; 19 agents were
listed by the signed API; read-only planner sessions completed for repositories in both accounts; the private
UI verified the owner; unsigned machine requests were rejected; the signed Slack challenge succeeded.
Direct Board and Slack self-answers and a Linear delegated-research round trip subsequently passed; see
[live acceptance](../../docs/BOARD-LIVE-ACCEPTANCE.md). Full feature delivery and repair flows still need a live acceptance run.
