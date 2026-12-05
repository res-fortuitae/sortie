# Slack

1. Replace `https://sortie.example.com` (three times) in `packages/integration-slack/manifest.json` with your
   `<url>`, in a copy. If `/agent` is taken in the workspace, keep the app to mentions and DMs: the name is fixed in code.
2. <https://api.slack.com/apps> → **Create New App → From a manifest**. One workspace; HTTP, not Socket Mode.
3. **Install to Workspace**. Bot token (`xoxb-…`) → `SLACK_BOT_TOKEN`; **Basic Information → Signing
   Secret** → `SLACK_SIGNING_SECRET`.
4. Ids: your profile → **⋮ → Copy member ID** (`U…`) → `OWNER_SLACK_USER_IDS`. Workspace `T…`, in the URL of
   Slack on the web → `OWNER_SLACK_TEAM_IDS`. Both are required: empty allows nobody.
5. Deploy, then **Event Subscriptions → Retry** on the request URL. Slack's challenge is signed, so it
   cannot pass before the secret is deployed.
6. `/invite @sortie` in each channel.

The manifest asks for `app_mentions:read`, `assistant:write`, `channels:history`, `chat:write`, `commands`,
`groups:history`, `im:history`, and subscribes `app_mention`, `message.channels`, `message.groups`, `message.im`,
`agent_session_stopped` (a test keeps it equal to what the code calls). `agent_view` cannot be switched back.

## Trigger

| Write | Effect |
|---|---|
| `@sortie coder fix the flaky test` | Runs `coder` in that thread |
| `coder fix the flaky test` in a DM | Same |
| `/agent coder fix the flaky test` | Same, in a new thread. Slack does not allow slash commands inside threads |
| `@sortie coder repo:owner/name …` | Runs in that repository, if the agent's `repositories` covers it (`owner/*` covers all of an owner's) |
| a reply in the thread | Follow-up, no mention needed |
| `stop`, or the stop button | Stops |

The mention must come first. Names after it are exact; a wrong one answers with the list. Guests and people
off the allowlist are ignored. Tool output is never posted to a channel.

**Unverified live:** creating the app while the request URL still fails, and agent sessions on your Slack plan (if the workspace lacks
them, the status calls fail harmlessly and messages still work).

## Repository selection

`repo:owner/name` is optional. Without it, Sortie asks which repository to use in the thread; it does not silently choose Sortie or start a sandbox. Reply with `owner/name`, `repo:owner/name`, or a GitHub repository URL. The original task is retained for 24 hours. Only the original requester can select the repository; `stop` cancels the pending request.
