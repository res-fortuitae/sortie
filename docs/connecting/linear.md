# Linear

1. As a workspace admin, create an application at <https://linear.app/settings/api/applications/new>:

   | Field | Value |
   |---|---|
   | Redirect URL | `<url>/integrations/linear/callback` |
   | Webhooks | On, `<url>/hooks/linear` |
   | Webhook events | **Agent session events** only |
   | Client credentials | Off |

   The app's name and icon are the agent's. Copy into `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`,
   `LINEAR_WEBHOOK_SECRET`.
2. Ids. With a personal API key (read), kept out of your shell history:

   ```sh
   curl -sS https://api.linear.app/graphql -H "Authorization: $LINEAR_API_KEY" \
     -H 'content-type: application/json' -d '{"query":"{ viewer { id } organization { id } }"}'
   ```

   `viewer.id` → `OWNER_LINEAR_USER_IDS`, `organization.id` → `OWNER_LINEAR_ORGANIZATION_IDS`. Delete the key afterwards.
3. Deploy, then open `<url>/integrations/linear/install`, sign in with `ADMIN_PASSWORD` and approve. The workspace must be in
   `OWNER_LINEAR_ORGANIZATION_IDS`. It asks for `read`, `write`,
   `app:assignable`, `app:mentionable` with `actor=app`. Choose the teams it may see. Tokens are refreshed by sortie. The page shown next can
   store a workspace API key; subscription agents do not need it.

## Trigger

| Do | Agent |
|---|---|
| Delegate an issue to the app | the issue's `agent:<name>` label, else the default |
| `@App reviewer look at the last change` | `reviewer` (a label on the issue outranks it) |
| `@App coder repo:owner/name fix it` | `coder`, in that repository |
| Reply in the agent session | follow-up |
| Stop in the session | stops |

The first word after the mention is the agent: `@App fix this` asks for `fix`. Two `agent:` labels, or labels
that cannot be read, refuse the run. The repository is `repo:owner/name` after the agent, else the issue's
`repo:owner/name` label, otherwise Sortie asks which repository to use and waits for your reply; two `repo:` labels refuse the run. The agent's `repositories`
must cover it. Progress, a three-step plan and the pull request link appear on the agent session.

When asked for a repository, reply with `owner/repository` or `repo:owner/repository` in the agent conversation. Sortie retains the original task for 24 hours and starts no sandbox until you choose. Reply `stop` to cancel. Only the original requester may select the repository.
