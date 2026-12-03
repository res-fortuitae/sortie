/**
 * Send a signed Linear `AgentSessionEvent` webhook.
 *
 *   bun run apps/fakes/src/send-linear-webhook.ts \
 *     --url http://localhost:1337/hooks/linear --secret "$LINEAR_WEBHOOK_SECRET" \
 *     --action created --session sess_1 --org org_fake \
 *     [--text "Do the thing"] [--team ENG] [--identifier ENG-1] [--title "…"] [--comment "@Sortie reviewer …"] [--user user_fake_1]
 */
import { parseArgs } from "node:util";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { deliverLinearWebhook } from "./linear-webhook.ts";

const USAGE =
  "usage: send-linear-webhook --url <worker>/hooks/linear --secret <secret> --action created|prompted|stop " +
  "--session <id> --org <orgId> [--text …] [--team ENG] [--identifier ENG-1] [--title …] [--comment …] [--user …]";

class Usage extends Schema.TaggedError<Usage>()("Usage", { message: Schema.String }) {}

const usage = (problem: string) => new Usage({ message: `${problem}\n${USAGE}` });

const optional = Schema.optionalKey(Schema.String);
const Arguments = Schema.Struct({
  url: Schema.String,
  action: Schema.Literals(["created", "prompted", "stop"]),
  session: Schema.String,
  org: Schema.String,
  secret: optional,
  text: optional,
  team: optional,
  identifier: optional,
  title: optional,
  comment: optional,
  user: optional,
});

const flag = { type: "string" } as const;
const parsed = Effect.try({
  try: () =>
    parseArgs({
      options: {
        url: flag,
        secret: flag,
        action: flag,
        session: flag,
        org: flag,
        text: flag,
        team: flag,
        identifier: flag,
        title: flag,
        comment: flag,
        user: flag,
      },
    }).values,
  catch: (cause) => usage(String(cause)),
});

const main = Effect.gen(function* () {
  const { url, session, org, secret: given, user, ...rest } = yield* parsed.pipe(
    Effect.flatMap((values) => Schema.decodeUnknownEffect(Arguments)(values)),
    Effect.mapError((error) => usage(error.message)),
  );
  const secret =
    given ??
    Redacted.value(
      yield* Config.Redacted("LINEAR_WEBHOOK_SECRET").pipe(Effect.mapError(() => usage("--secret or LINEAR_WEBHOOK_SECRET is needed"))),
    );
  const response = yield* deliverLinearWebhook(url, secret, {
    ...rest,
    sessionId: session,
    organizationId: org,
    ...(user === undefined ? {} : { creator: { id: user, name: user, email: `${user}@example.com` } }),
  });
  const answer = yield* response.text;
  yield* Console.log(`${response.status}${answer === "" ? "" : `\n${answer}`}`);
  if (response.status < 200 || response.status >= 300) return yield* usage("the webhook was refused");
}).pipe(
  Effect.catchTag("Usage", (error) => Console.error(error.message).pipe(Effect.andThen(Effect.fail(error)))),
  Effect.provide(FetchHttpClient.layer),
);

BunRuntime.runMain(main, { disableErrorReporting: true });
