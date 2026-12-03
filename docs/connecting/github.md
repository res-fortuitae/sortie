# GitHub

The GitHub App is always required: it clones, pushes and opens pull requests. The webhook makes it a trigger.

1. Create it: **Settings → Developer settings → GitHub Apps → New**.

   | Field | Value |
   |---|---|
   | Callback URL | `<url>/github/callback` (linking your account, optional to use) |
   | Webhook | Active, `<url>/hooks/github`, content type JSON |
   | Webhook secret | `openssl rand -hex 32` → `GITHUB_WEBHOOK_SECRET` |
   | Repository permissions | Contents, Pull requests, Issues and Checks: read and write. Metadata: read |
   | Events | Issue comment, Issues, Pull request, Pull request review comment |
   | Where installable | Only on this account |

   Without the trigger, Contents and Pull requests are enough and the webhook can stay off.
2. Copy App ID, slug (the last part of the App's public URL), client ID; generate a client secret and a private key. GitHub's key is PKCS#1:

   ```sh
   openssl pkcs8 -topk8 -nocrypt -in app.private-key.pem -out app.pkcs8.pem
   ```

   Put it in `GITHUB_APP_PRIVATE_KEY` as a double-quoted multi-line value.
3. Install it on chosen repositories only.
4. Ids (never logins):

   ```sh
   gh api user --jq .id                        # OWNER_GITHUB_USER_IDS
   gh api repos/OWNER/REPO --jq .id            # OWNER_GITHUB_REPOSITORY_IDS
   ```

   `OWNER_GITHUB_INSTALLATION_IDS`: the number at the end of the installation's settings URL.
5. Deploy. In the App's **Advanced** tab, redeliver the ping: it answers 200 `{"pong":true}`.

## Trigger

On a **private** repository's issue, pull request or review comment, as an allowlisted user:

| Write | Effect |
|---|---|
| `/sortie reviewer check the error handling` | Runs `reviewer` |
| `/sortie` | Runs the default agent on the issue |
| label `agent:planner` | Runs `planner`. The issue text is the instruction only if you wrote it |
| any other comment in that thread | Follow-up |
| `/sortie stop` | Stops |

`/sortie fix it` asks for an agent named `fix`. Comments starting `!board` or another `/command` are ignored.
Status is one edited comment, a check run named `Sortie` on pull requests, and an eyes reaction.

Refused: public repositories, forks, bots, comments written by a GitHub App with your token, repositories the agent does
not cover. On a pull request, sortie works on a new branch based on its head and opens its own pull request.

Linking your account (settings page) makes you author of commits and pull requests. Deliveries missed while
the Worker was down are not resent by GitHub: redeliver them in **Advanced**.
