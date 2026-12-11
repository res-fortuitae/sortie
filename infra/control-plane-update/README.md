# Control-plane code update

Ships the working tree's Worker code (agent registry, GitHub MCP, routes) to the **live** control-plane Worker without Alchemy's plan, its local state, `.env.prod`, or any Boat snapshot. Not a replacement for `alchemy deploy`: bindings, secrets, queues, buckets, Durable Object classes and compatibility settings are never changed here, only code.

## How it stays safe

- A Cloudflare **version upload** takes no traffic and carries no script-level settings (tags, observability, crons, routes, tail consumers) and no Durable Object migration. Alchemy's own `putWorkerVersion` uses the same call.
- Every live binding is sent as `{ "type": "inherit", "name": … }` with `?bindings_inherit=strict`: Cloudflare keeps the stored value server-side (secrets included) and rejects the upload with error 10057 if one cannot be resolved. `inherit` resolves against the **latest uploaded** version, so the tool refuses unless that is also the single version serving 100% of traffic.
- The new version must re-declare the live Durable Object `exports` unchanged (no new class, no rename, no delete).
- After the upload, before any traffic: the new version's bindings (name and type), Durable Object exports, compatibility date/flags and migration tag are compared with the live version. Any difference stops the run; the uploaded version stays unused.
- Binding values are never printed; the only values read are `ALCHEMY_STACK_NAME` and `ALCHEMY_STAGE` (the bundle is built with the live stack identity). Errors print a tag and message, never a cause.
- Nothing reads a file for configuration. Only `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `SORTIE_WORKER_SCRIPT` from the process environment are used; run with `bun --no-env-file`.

## Use

```sh
export CLOUDFLARE_ACCOUNT_ID=…      # identifiers, not secrets
export SORTIE_WORKER_SCRIPT=…       # the live script name
# CLOUDFLARE_API_TOKEN is injected by the caller from an existing Cloudflare profile.

bun --no-env-file test infra/control-plane-update                                   # offline
bun --no-env-file infra/control-plane-update/run.ts plan                            # read-only API calls, local build
bun --no-env-file infra/control-plane-update/run.ts upload                          # new version, no traffic, verified
bun --no-env-file infra/control-plane-update/run.ts deploy --version <uploaded> --base <live>   # 100% to the new version
```

`deploy` prints the rollback: the same command with `--rollback --version <previous live> --base <new>`. A normal deployment requires the target to be the latest upload; an explicit rollback requires the current live version to be the latest upload. Both re-check that the live version is still `--base` and preserve the same configuration checks.

## What it does not carry

A binding the new code needs but the live Worker lacks (a new `Config` key, queue, bucket, snapshot name) cannot come from here: use `alchemy deploy` for that. Check first with `git diff --name-only <live commit> HEAD -- alchemy.run.ts apps/control-plane/src/Worker.ts apps/control-plane/src/Boat.ts apps/control-plane/src/Settings.ts environments`. Alchemy's local state does not learn of this upload; the next `alchemy deploy` re-uploads the full script.
