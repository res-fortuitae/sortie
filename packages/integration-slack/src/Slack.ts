import { resultMarkdown } from "@sortie/core/ResultText";
import { AgentRegistry, IntegrationError, InvalidWebhook, reportEvent, TriggerAllowlist } from "@sortie/core";
import { clampEvent } from "@sortie/core/EventLimits";
import type {
  InboundEvent,
  InboundResponse,
  Integration,
  Link,
  Reporter,
  ReporterContext,
  SessionEvent,
  SessionStarted,
} from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { layerSlackApi, SlackApi, toIntegrationError, within } from "./Api.ts";
import type { Block, Reply, SessionStatus, SlackError } from "./Api.ts";
import type { SlackSettings } from "./Config.ts";
import { isStop, parseCommand } from "./Command.ts";
import { code, escape, oneLine, plainText, split, toMrkdwn } from "./Mrkdwn.ts";
import { SlackThreads } from "./Threads.ts";
import { deliveryId, epochMs, externalSessionId, LINK_ACTION, parseThread, receive, SOURCE, STOP_ACTION } from "./Webhook.ts";
import type { Actor, Incoming, Thread } from "./Webhook.ts";

export class SlackIntegration extends Context.Service<SlackIntegration, Integration>()("SlackIntegration") {}

/** Slack wants its answer within 3 s; each of these calls happens at most once before it. */
const EDGE_TIMEOUT = "1 second";
/** Lookup of a thread's session, before the answer. */
const LOOKUP_TIMEOUT = "1 second";
const ENRICH_TIMEOUT = "8 seconds";
/** Pace of edits to the progress message. */
export const PROGRESS_INTERVAL_MS = 3_000;
/** `processing` lapses after an hour; it is renewed while the agent works. */
const PROCESSING_RENEW_MS = 10 * 60 * 1000;
const CONTEXT_MESSAGES = 50;
const CONTEXT_CHARS = 8_000;

const TITLE_CHARS = 80;
const BUTTON_CHARS = 75;
const BUTTON_URL_CHARS = 3_000;

interface Progress {
  readonly processingAt: number | null;
  readonly updatedAt: number | null;
  /** Messages already posted of the outbound event `seq`, for its retry. */
  readonly seq: number;
  readonly posted: number;
}

interface Outgoing {
  readonly text: string;
  readonly blocks?: ReadonlyArray<Block>;
  /** A user to message directly, instead of the thread. */
  readonly to?: string;
}

const IDLE: Progress = { processingAt: null, updatedAt: null, seq: 0, posted: 0 };

const refOf = (actor: Pick<Actor, "teamId">, thread: Thread) => ({
  source: SOURCE,
  tenantId: actor.teamId,
  externalSessionId: externalSessionId(thread),
});

const asked = (messageId: string, ts: string | undefined) => {
  const at = epochMs(ts);
  return { messageId, ...(at === undefined ? {} : { at }) };
};

const section = (mrkdwn: string): Block => ({ type: "section", text: { type: "mrkdwn", text: mrkdwn, verbatim: true } });

const label = (text: string) => ({ type: "plain_text", text: oneLine(text, BUTTON_CHARS) || "Open" });

const linkButton = (link: Link, index: number): Block => ({
  type: "button",
  action_id: `${LINK_ACTION}_${index}`,
  text: label(link.label),
  url: link.url,
});

const isButtonUrl = (url: string) => /^https?:\/\//.test(url) && url.length <= BUTTON_URL_CHARS;

/** A message with link buttons; a URL Slack would refuse is written out instead. */
const withLinks = (mrkdwn: string, links: ReadonlyArray<Link>) => {
  const buttons = links.filter((link) => isButtonUrl(link.url));
  const written = links.filter((link) => !isButtonUrl(link.url)).map((link) => `${escape(link.label)}: ${code(link.url)}`);
  const text = [mrkdwn, ...written].join("\n");
  return {
    text,
    ...(buttons.length === 0
      ? {}
      : { blocks: [section(text), { type: "actions", elements: buttons.map(linkButton) } satisfies Block] }),
  };
};

const progressBlocks = (mrkdwn: string, context: ReporterContext | SessionStarted): ReadonlyArray<Block> => [
  section(mrkdwn),
  {
    type: "actions",
    elements: [
      { type: "button", action_id: STOP_ACTION, style: "danger", text: label("Stop"), value: context.externalSessionId },
    ],
  },
];

/** Others' words, as data for the prompt; the trigger itself and what came after it are left out. */
const threadContext = (replies: ReadonlyArray<Reply>, triggerTs: string): string =>
  replies
    .filter((reply) => Number(reply.ts) < Number(triggerTs) && (reply.text ?? "") !== "")
    .map((reply) => `${reply.user ?? reply.bot_id ?? "unknown"}: ${plainText(reply.text ?? "")}`)
    .join("\n\n")
    .slice(-CONTEXT_CHARS);

const ephemeral = (text: string): InboundResponse => ({
  status: 200,
  contentType: "application/json",
  body: JSON.stringify({ response_type: "ephemeral", text }),
});

const plain = (body: string): InboundResponse => ({ status: 200, contentType: "text/plain", body });

/** The integration over an existing `SlackApi`. */
const layerSlackIntegration = (
  settings: Pick<SlackSettings, "signingSecret">,
): Layer.Layer<SlackIntegration, never, SlackApi | SlackThreads | TriggerAllowlist | AgentRegistry> =>
  Layer.effect(
    SlackIntegration,
    Effect.gen(function* () {
      const api = yield* SlackApi;
      const threads = yield* SlackThreads;
      const allowlist = yield* TriggerAllowlist;
      const agents = yield* AgentRegistry;
      const known = agents.list.map((agent) => agent.name);
      /** Pacing only: losing it costs a few extra calls (or a repeated part of a long answer). */
      const sessions = yield* Ref.make<ReadonlyMap<string, Progress>>(new Map());

      const progressOf = (key: string) => Ref.get(sessions).pipe(Effect.map((map) => map.get(key) ?? IDLE));
      const remember = (key: string, change: (progress: Progress) => Progress) =>
        Ref.update(sessions, (map) => new Map(map).set(key, change(map.get(key) ?? IDLE)));
      const forget = (key: string) =>
        Ref.update(sessions, (map) => new Map([...map].filter(([other]) => other !== key)));

      const ignoreErrors =
        (what: string) =>
        <A, R>(effect: Effect.Effect<A, SlackError, R>): Effect.Effect<void, never, R> =>
          effect.pipe(
            Effect.asVoid,
            Effect.catch((error) => Effect.logWarning(`slack: ${what}: ${toIntegrationError(error).message}`)),
          );

      const mayTrigger = (actor: Actor): Effect.Effect<boolean> =>
        allowlist.check({ source: SOURCE, teamId: actor.teamId, userId: actor.userId, isBot: false }).pipe(
          Effect.as(true),
          Effect.catchTag("TriggerNotAllowed", (refused) =>
            Effect.logInfo(`slack: ignored ${refused.userId} of ${actor.teamId}: ${refused.reason}`).pipe(Effect.as(false)),
          ),
        );

      // ── inbound ──

      /** The thread's session. A failed lookup refuses the delivery, so that Slack retries it. */
      const findThread = (actor: Actor, thread: Thread) =>
        threads.find(refOf(actor, thread)).pipe(
          Effect.timeoutOrElse({
            duration: LOOKUP_TIMEOUT,
            orElse: () => Effect.fail(new IntegrationError({ integration: SOURCE, message: "timed out" })),
          }),
          Effect.mapError(() => new InvalidWebhook({ reason: "thread lookup failed", code: "unavailable" })),
        );

      const started = (
        actor: Actor,
        thread: Thread,
        messageTs: string,
        command: { readonly agent: string; readonly repository?: string; readonly text: string },
      ): InboundEvent => ({
        _tag: "SessionStarted",
        ...refOf(actor, thread),
        requester: { id: actor.userId },
        task: { title: oneLine(command.text, TITLE_CHARS), body: command.text },
        hints: {
          agent: command.agent,
          ...(command.repository === undefined ? {} : { repository: command.repository }),
        },
        meta: { channel: thread.channel, threadTs: thread.threadTs, messageTs, userId: actor.userId },
        ...asked(messageTs, messageTs),
      });

      const said = (message: Extract<Incoming, { _tag: "Said" }>): Effect.Effect<ReadonlyArray<InboundEvent>, InvalidWebhook> =>
        Effect.gen(function* () {
          const { actor, thread } = message;
          if (!(yield* mayTrigger(actor))) return [];
          const found = message.inThread ? yield* findThread(actor, thread) : Option.none();
          if (Option.isSome(found) && found.value.startedBy !== message.ts) {
            const body = plainText(message.text).trim();
            const author = { id: actor.userId };
            if (body === "") return [];
            return isStop(body)
              ? [{ _tag: "StopRequested", ...refOf(actor, thread), author, ...asked(message.ts, message.ts) }]
              : [{ _tag: "UserPrompted", ...refOf(actor, thread), author, body, ...asked(message.ts, message.ts) }];
          }
          if (!message.addressed) return [];
          const command = isStop(message.text)
            ? { _tag: "Invalid" as const, message: "Nothing is running in this thread." }
            : parseCommand(message.text, known);
          if (command._tag === "Run") return [started(actor, thread, message.ts, command)];
          // Slack retries what it thinks was not received; the reply is worth one attempt.
          if (!message.retry) {
            yield* api
              .postMessage({ channel: thread.channel, threadTs: thread.threadTs, text: escape(command.message) })
              .pipe(within(EDGE_TIMEOUT, "chat.postMessage"), ignoreErrors("command error not delivered"));
          }
          return [];
        });

      const stop = ({ actor, thread, id, ts }: Extract<Incoming, { _tag: "Stop" }>) =>
        Effect.gen(function* () {
          if (!(yield* mayTrigger(actor))) return [];
          if (Option.isSome(yield* findThread(actor, thread))) {
            return [{ _tag: "StopRequested", ...refOf(actor, thread), author: { id: actor.userId }, ...asked(id, ts) } satisfies InboundEvent];
          }
          // Nobody else will: Slack leaves the status to the app.
          yield* api
            .setStatus(thread, "active")
            .pipe(within(EDGE_TIMEOUT, "agents.sessions.setStatus"), ignoreErrors("status not cleared"));
          return [];
        });

      /** A command has no message to reply to: the root of its thread is posted here. */
      const slash = (request: Extract<Incoming, { _tag: "Slash" }>): Effect.Effect<ReadonlyArray<InboundEvent>> =>
        Effect.gen(function* () {
          const command = parseCommand(request.text, known);
          if (command._tag === "Invalid" || !(yield* mayTrigger(request.actor))) return [];
          const root = `<@${request.actor.userId}> asked *${command.agent}*: ${escape(oneLine(command.text, 500))}`;
          return yield* api.postMessage({ channel: request.channel, text: root }).pipe(
            within(EDGE_TIMEOUT, "chat.postMessage"),
            Effect.map(({ ts }) => [
              started(request.actor, { channel: request.channel, threadTs: ts }, ts, command),
            ]),
            Effect.catch((error) =>
              api.respond(request.responseUrl, "I could not post here, so nothing was started. Invite me to this conversation first.").pipe(
                within(EDGE_TIMEOUT, "response_url"),
                ignoreErrors("command failure not delivered"),
                Effect.andThen(Effect.logWarning(`slack: ${toIntegrationError(error).message}`)),
                Effect.as([]),
              ),
            ),
          );
        });

      const decode: Integration["decode"] = (request) =>
        Effect.gen(function* () {
          const incoming = yield* receive(settings.signingSecret, request);
          switch (incoming._tag) {
            case "Ignored":
              yield* Effect.logDebug(`slack: ${incoming.reason}`);
              return [];
            case "Challenge":
            case "SslCheck":
              return [];
            case "Said":
              return yield* said(incoming);
            case "Stop":
              return yield* stop(incoming);
            case "Slash":
              return yield* slash(incoming);
          }
        }).pipe(Effect.map((events) => events.map(clampEvent)));

      const respond: NonNullable<Integration["respond"]> = (request) =>
        Effect.gen(function* () {
          const incoming = yield* receive(settings.signingSecret, request);
          switch (incoming._tag) {
            case "Challenge":
              return plain(incoming.challenge);
            case "SslCheck":
              return plain("");
            case "Slash": {
              if (!(yield* mayTrigger(incoming.actor))) return ephemeral("You are not allowed to start agents here.");
              const command = parseCommand(incoming.text, known);
              return command._tag === "Invalid" ? ephemeral(escape(command.message)) : null;
            }
            default:
              return null;
          }
        });

      const acknowledge = (event: SessionStarted) =>
        Effect.gen(function* () {
          const { userId } = event.meta;
          const thread = yield* threadOf(event);
          yield* api
            .setStatus(thread, "processing", { title: event.task.title, initiator: userId ?? event.requester.id })
            .pipe(within(EDGE_TIMEOUT, "agents.sessions.setStatus"), ignoreErrors("status not set"));
        });

      /** Off the deadline: the surrounding thread as context, and the message progress is written to. */
      const enrich = (event: SessionStarted): Effect.Effect<SessionStarted> =>
        Effect.gen(function* () {
          const { channel, threadTs, messageTs } = event.meta;
          if (!channel || !threadTs || !messageTs) return event;
          const thread = { channel, threadTs };
          const context =
            messageTs === threadTs
              ? ""
              : yield* api.replies(thread, CONTEXT_MESSAGES).pipe(
                  Effect.map((replies) => threadContext(replies, messageTs)),
                  Effect.catch((error) =>
                    Effect.logWarning(`slack: no thread context: ${toIntegrationError(error).message}`).pipe(Effect.as("")),
                  ),
                );
          const text = `Starting *${escape(event.hints.agent ?? "agent")}*…`;
          const progress = event.meta["progressTs"]
            ? Option.none()
            : yield* api.postMessage({ ...thread, text, blocks: progressBlocks(text, event) }).pipe(
                Effect.asSome,
                Effect.catch((error) =>
                  Effect.logWarning(`slack: no progress message: ${toIntegrationError(error).message}`).pipe(
                    Effect.as(Option.none<{ readonly ts: string }>()),
                  ),
                ),
              );
          return {
            ...event,
            task: context === "" ? event.task : { ...event.task, context },
            meta: Option.isNone(progress) ? event.meta : { ...event.meta, progressTs: progress.value.ts },
          };
        }).pipe(Effect.timeoutOrElse({ duration: ENRICH_TIMEOUT, orElse: () => Effect.succeed(event) }));

      // ── outbound ──

      const threadOf = (context: { readonly externalSessionId: string }): Effect.Effect<Thread, IntegrationError> =>
        Option.match(parseThread(context.externalSessionId), {
          onNone: () =>
            Effect.fail(
              new IntegrationError({ integration: SOURCE, message: "not a Slack thread", retryable: false, gone: true }),
            ),
          onSome: Effect.succeed,
        });

      const key = (context: ReporterContext) => `${context.tenantId}/${context.externalSessionId}`;

      /** Before the message it goes with, so a retry posts nothing twice. A workspace without agent sessions refuses it. */
      const settleStatus = (context: ReporterContext, status: SessionStatus) =>
        Effect.gen(function* () {
          const thread = yield* threadOf(context);
          yield* api.setStatus(thread, status).pipe(
            Effect.catchTag("SlackRejected", (error) => Effect.logDebug(`slack: ${toIntegrationError(error).message}`)),
            Effect.mapError(toIntegrationError),
          );
          yield* remember(key(context), (progress) => ({ ...progress, processingAt: null }));
        });

      /** Post each message once per outbound event `seq`, resuming where a failed attempt ended. */
      const postAll = (
        context: ReporterContext,
        seq: number | null,
        messages: ReadonlyArray<Outgoing>,
      ) =>
        Effect.gen(function* () {
          const thread = yield* threadOf(context);
          const progress = yield* progressOf(key(context));
          const done = seq !== null && progress.seq === seq ? progress.posted : 0;
          yield* Effect.forEach(
            messages.slice(done),
            ({ to, ...message }, index) =>
              api.postMessage(to === undefined ? { ...thread, ...message } : { channel: to, ...message }).pipe(
                Effect.mapError(toIntegrationError),
                Effect.andThen(
                  seq === null
                    ? Effect.void
                    : remember(key(context), (current) => ({ ...current, seq, posted: done + index + 1 })),
                ),
              ),
            { discard: true },
          );
        });

      const texts = (markdown: string, fallback: string) => {
        const parts = split(toMrkdwn(markdown));
        return (parts.length === 0 ? [fallback] : parts).map((text) => ({ text }));
      };

      const updateProgress = (context: ReporterContext, text: string, running: boolean) =>
        Effect.gen(function* () {
          const ts = context.meta["progressTs"];
          if (ts === undefined) return;
          const thread = yield* threadOf(context);
          yield* api
            .updateMessage({
              channel: thread.channel,
              ts,
              text,
              blocks: running ? progressBlocks(text, context) : [section(text)],
            })
            .pipe(Effect.mapError(toIntegrationError));
        });

      /** One line of what the agent is doing now, at most every few seconds. */
      const working = (context: ReporterContext, text: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const progress = yield* progressOf(key(context));
          if (progress.processingAt === null || now - progress.processingAt >= PROCESSING_RENEW_MS) {
            const thread = yield* threadOf(context);
            yield* remember(key(context), (current) => ({ ...current, processingAt: now }));
            yield* api.setStatus(thread, "processing").pipe(ignoreErrors("status not set"));
          }
          if (progress.updatedAt !== null && now - progress.updatedAt < PROGRESS_INTERVAL_MS) return;
          yield* remember(key(context), (current) => ({ ...current, updatedAt: now }));
          yield* updateProgress(context, text, true);
        });

      /** The turn is over: whatever happens to the progress line, the answer has been delivered. */
      const rest = (context: ReporterContext, text: string) =>
        updateProgress(context, text, false).pipe(
          Effect.catch((error) => Effect.logDebug(`slack: ${error.message}`)),
        );

      const reporterAt = (context: ReporterContext, seq: number | null): Reporter => ({
        thought: (text) => working(context, escape(oneLine(text, 200))),
        // Tool output never reaches a channel.
        action: (action, parameter) =>
          working(context, `${code(oneLine(action, 60))} ${parameter.trim() === "" ? "" : code(oneLine(parameter, 200))}`.trim()),
        response: (markdown) => postAll(context, seq, texts(markdown, "Done.")),
        error: (markdown) =>
          settleStatus(context, "active").pipe(
            Effect.andThen(postAll(context, seq, texts(`:warning: ${markdown}`, ":warning: Something went wrong."))),
            Effect.andThen(rest(context, "Failed.")),
          ),
        // The link is the requester's own: never shown to a channel.
        requestAuth: (prompt) =>
          Effect.gen(function* () {
            const userId = context.meta["userId"];
            if (userId === undefined) {
              return yield* new IntegrationError({ integration: SOURCE, message: "no user to ask", retryable: false });
            }
            const body = split(toMrkdwn(prompt.body), 2_900)[0] ?? "Please sign in.";
            yield* settleStatus(context, "suspended");
            yield* postAll(context, seq, [
              { to: userId, ...withLinks(body, [{ label: `Connect ${prompt.providerName}`, url: prompt.url }]) },
              { text: `I need access to ${escape(prompt.providerName)} to continue. I sent you a direct message.` },
            ]);
          }),
        addLink: (link) => postAll(context, seq, [withLinks(escape(oneLine(link.label, 200)), [link])]),
      });

      const deliver = (event: SessionEvent, context: ReporterContext): Effect.Effect<void, IntegrationError> => {
        const { body, seq } = event;
        const reporter = reporterAt(context, seq);
        switch (body._tag) {
          case "Warning":
          case "RateLimited":
            return postAll(context, seq, texts(body.text, "Warning."));
          case "TurnCompleted": {
            if (body.isError) return reporter.error(body.text);
            const pr = body.handoff.pullRequest;
            return settleStatus(context, body.handoff.outcome === "needs_input" ? "suspended" : "active").pipe(
              Effect.andThen(
                postAll(context, seq, [
                  ...texts(resultMarkdown(body.text, body.handoff.structured), "Done."),
                  ...(pr === null ? [] : [withLinks(`Pull request #${pr.number}`, [{ label: "Open pull request", url: pr.url }])]),
                ]),
              ),
              Effect.andThen(rest(context, "Finished. Reply here to continue.")),
            );
          }
          case "Stopped":
            return settleStatus(context, "active").pipe(
              Effect.andThen(postAll(context, seq, texts(resultMarkdown(body.handoff.summary, body.handoff.structured), "Stopped."))),
              Effect.andThen(rest(context, "Stopped. Reply here to continue.")),
              Effect.andThen(forget(key(context))),
            );
          case "Completed":
            return settleStatus(context, "active").pipe(Effect.andThen(forget(key(context))));
          case "Failed":
            return reportEvent(reporter, body).pipe(Effect.andThen(forget(key(context))));
          default:
            return reportEvent(reporter, body);
        }
      };

      return SlackIntegration.of({
        id: SOURCE,
        decode,
        respond,
        deliveryId,
        acknowledge,
        enrich,
        reporter: (context) => reporterAt(context, null),
        deliver,
      });
    }),
  );

/** Single workspace: the bot token comes from the settings. */
export const layerSlack = (
  settings: SlackSettings,
): Layer.Layer<SlackIntegration, never, HttpClient.HttpClient | SlackThreads | TriggerAllowlist | AgentRegistry> =>
  layerSlackIntegration(settings).pipe(Layer.provide(layerSlackApi(settings)));
