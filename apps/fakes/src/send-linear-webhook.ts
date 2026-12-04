/**
 * Send a signed Linear `AgentSessionEvent` webhook.
 *
 *   bun run apps/fakes/src/send-linear-webhook.ts \
 *     --url http://localhost:1337/hooks/linear --secret "$LINEAR_WEBHOOK_SECRET" \
 *     --action created --session sess_1 --org org_fake \
 *     [--text "Do the thing"] [--team ENG] [--identifier ENG-1] [--title "…"] [--comment "@Sortie reviewer …"] [--user user_fake_1]
 */
import { parseArgs } from "node:util";
import { sendLinearWebhook, type WebhookAction } from "./linear-webhook.ts";

const usage =
  "usage: send-linear-webhook --url <worker>/hooks/linear --secret <secret> --action created|prompted|stop " +
  "--session <id> --org <orgId> [--text …] [--team ENG] [--identifier ENG-1] [--title …] [--comment …] [--user …]";

const main = async () => {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      secret: { type: "string" },
      action: { type: "string" },
      session: { type: "string" },
      org: { type: "string" },
      text: { type: "string" },
      team: { type: "string" },
      identifier: { type: "string" },
      title: { type: "string" },
      comment: { type: "string" },
      user: { type: "string" },
      help: { type: "boolean" },
    },
  });
  const secret = values.secret ?? process.env["LINEAR_WEBHOOK_SECRET"];
  const action = values.action as WebhookAction | undefined;
  if (values.help || !values.url || !secret || !values.session || !values.org) {
    console.error(usage);
    process.exit(values.help ? 0 : 2);
  }
  if (action !== "created" && action !== "prompted" && action !== "stop") {
    console.error(`--action must be created, prompted or stop\n${usage}`);
    process.exit(2);
  }
  const response = await sendLinearWebhook(values.url, secret, {
    action,
    sessionId: values.session,
    organizationId: values.org,
    ...(values.text !== undefined ? { text: values.text } : {}),
    ...(values.team !== undefined ? { team: values.team } : {}),
    ...(values.identifier !== undefined ? { identifier: values.identifier } : {}),
    ...(values.title !== undefined ? { title: values.title } : {}),
    ...(values.comment !== undefined ? { comment: values.comment } : {}),
    ...(values.user !== undefined ? { creator: { id: values.user, name: values.user, email: `${values.user}@example.com` } } : {}),
  });
  console.log(`${response.status} ${response.statusText}`);
  const text = await response.text();
  if (text) console.log(text);
  process.exit(response.ok ? 0 : 1);
};

await main();
