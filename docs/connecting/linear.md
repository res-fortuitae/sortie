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
| Delegate an issue you wrote with `agent:milo` in its description | `milo` |
| Delegate any other issue | the issue's `agent:<name>` label, else its project's, else the default |
| `@App reviewer look at the last change` | `reviewer` (a label on the issue outranks it) |
| `@App look at this, agent:milo` | `milo`; an explicit `agent:` outranks every label |
| `@App coder repo:owner/name fix it` | `coder`, in that repository |
| Reply in the agent session | follow-up |
| Stop in the session | stops |

Which agent, first match wins:

1. `agent:<name>` anywhere in your request: the comment that mentions the app, or, when you delegate an issue
   you wrote yourself, its description. Someone else's description is only context and names nothing.
2. The issue's `agent:<name>` label.
3. The first word after the mention: `@App fix this` asks for `fix`.
4. The project's `agent:<name>` label.
5. The default agent.

Which repository, first match wins: `repo:owner/name` in your request (right after the agent or anywhere in it,
or in the description of an issue you wrote and delegate), the issue's `repo:owner/name` label, the project's
`repo:owner/name` label. Otherwise Sortie asks which repository to use and waits for your reply. Naming two
agents or two repositories at the deciding level, or labels that cannot be read, refuses the run. The agent's
`repositories` must cover the repository. Progress, a three-step plan and the pull request link appear on the
agent session.

When asked for a repository, reply with `owner/repository` or `repo:owner/repository` in the agent conversation. Sortie retains the original task for 24 hours and starts no sandbox until you choose. Reply `stop` to cancel. Only the original requester may select the repository.
