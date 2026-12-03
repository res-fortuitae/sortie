/**
 * The status comment: one per thread, edited in place. Its state travels in a
 * hidden marker, so any isolate can continue it. Everything here is pure.
 */
import { Crypto } from "@sortie/core";
import type { HandoffResult, SessionEventBody, SessionKey } from "@sortie/core";
import type { CheckConclusion } from "@sortie/github";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { inlineCode, link, oneLine, safeMarkdown } from "./Markdown.ts";

export const Phase = Schema.Literals(["starting", "working", "waiting", "done", "failed", "stopped"]);
export type Phase = typeof Phase.Type;

export const StatusState = Schema.Struct({
  phase: Phase,
  agent: Schema.NullOr(Schema.String),
  /** The latest progress line. */
  note: Schema.String,
  links: Schema.Array(Schema.Struct({ label: Schema.String, url: Schema.String })),
  /** The last event shown; an older one is a repeat. */
  seq: Schema.Int,
  at: Schema.Int,
});
export type StatusState = typeof StatusState.Type;

export const startingState = (agent: string | undefined, at: number): StatusState => ({
  phase: "starting",
  agent: agent ?? null,
  note: "Starting a sandbox for this task…",
  links: [],
  seq: 0,
  at,
});

const LABEL: Record<Phase, string> = {
  starting: "starting",
  working: "working",
  waiting: "turn finished",
  done: "done",
  failed: "failed",
  stopped: "stopped",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const StateJson = Schema.fromJsonString(StatusState);

const prefix = (key: SessionKey) => `<!-- sortie:status ${key} `;

export const renderStatus = (key: SessionKey, state: StatusState): string => {
  const lines = [
    `${prefix(key)}${Crypto.toBase64Url(encoder.encode(Schema.encodeSync(StateJson)(state)))} -->`,
    `**Sortie${state.agent === null ? "" : ` · ${inlineCode(state.agent, 40)}`}** · ${LABEL[state.phase]}`,
    ...(state.note === "" ? [] : ["", state.note]),
    ...(state.links.length === 0 ? [] : ["", ...state.links.map((item) => `- ${link(item.label, item.url)}`)]),
    ...(state.phase === "done" || state.phase === "failed" || state.phase === "stopped"
      ? []
      : ["", "<sub>Reply to steer it, or comment `/sortie stop`.</sub>"]),
  ];
  return lines.join("\n");
};

/** The state in a comment body, if that comment is this session's status comment. */
export const parseStatus = (key: SessionKey, body: string): Option.Option<StatusState> => {
  const start = prefix(key);
  if (!body.startsWith(start)) return Option.none();
  const encoded = /^([A-Za-z0-9_-]+) -->/.exec(body.slice(start.length))?.[1];
  if (encoded === undefined || encoded.length % 4 === 1) return Option.none();
  return Schema.decodeUnknownOption(StateJson)(decoder.decode(Crypto.fromBase64Url(encoded)));
};

export const isStatusComment = (body: string): boolean => body.startsWith("<!-- sortie:status ");

/** Marks the comment carrying the answer of event `seq`, so a redelivery finds it. */
export const answerMarker = (key: SessionKey, seq: number, at: number): string => `<!-- sortie:answer ${key} ${seq} ${at} -->`;

const addLinks = (links: StatusState["links"], added: StatusState["links"]): StatusState["links"] => [
  ...links.filter((item) => !added.some((other) => other.url === item.url)),
  ...added,
].slice(-10);

const handoffLinks = (handoff: HandoffResult): StatusState["links"] => [
  ...(handoff.pullRequest === null ? [] : [{ label: `Pull request #${handoff.pullRequest.number}`, url: handoff.pullRequest.url }]),
  ...(handoff.rescue?.url === undefined ? [] : [{ label: "Rescued work (not pushed)", url: handoff.rescue.url }]),
];

const outcomeNote = (handoff: HandoffResult): string => {
  const commits = `${handoff.commits} ${handoff.commits === 1 ? "commit" : "commits"}`;
  return handoff.commits > 0 ? `${commits} on ${inlineCode(handoff.branch)}${handoff.pushed ? "" : " (not pushed)"}.` : "No commits.";
};

/** What an event changes in the status. */
const patch = (body: SessionEventBody, state: StatusState): Partial<StatusState> => {
  switch (body._tag) {
    case "Thought":
      return { phase: "working", note: safeMarkdown(oneLine(body.text)) };
    case "Action":
      return { phase: "working", note: `${inlineCode(body.tool, 60)} ${body.parameter === "" ? "" : inlineCode(body.parameter)}`.trim() };
    case "Message":
      return { phase: "working" };
    case "McpCall":
      return {};
    case "Warning":
    case "RateLimited":
      return { note: `Warning: ${safeMarkdown(oneLine(body.text, 400))}` };
    case "Link":
      return { links: addLinks(state.links, [{ label: body.label, url: body.url }]) };
    case "AuthRequired":
      return { phase: "waiting", note: `Waiting for ${safeMarkdown(oneLine(body.providerName))} credentials.` };
    case "TurnCompleted":
      return {
        phase: "waiting",
        agent: body.handoff.agent,
        note: outcomeNote(body.handoff),
        links: addLinks(state.links, handoffLinks(body.handoff)),
      };
    case "Completed":
      return {
        phase: "done",
        agent: body.handoff.agent,
        note: outcomeNote(body.handoff),
        links: addLinks(state.links, handoffLinks(body.handoff)),
      };
    case "Failed":
      return {
        phase: "failed",
        agent: body.handoff.agent,
        note: safeMarkdown(oneLine(failureText(body.handoff), 400)),
        links: addLinks(state.links, handoffLinks(body.handoff)),
      };
    case "Stopped":
      return {
        phase: "stopped",
        agent: body.handoff.agent,
        note: outcomeNote(body.handoff),
        links: addLinks(state.links, handoffLinks(body.handoff)),
      };
  }
};

export const isRepeat = (state: StatusState, event: { readonly seq: number; readonly at: number }): boolean =>
  event.seq <= state.seq && event.at <= state.at;

export const applyEvent = (
  state: StatusState,
  event: { readonly seq: number; readonly at: number; readonly body: SessionEventBody },
): StatusState => ({ ...state, ...patch(event.body, state), seq: event.seq, at: event.at });

const failureText = (handoff: HandoffResult): string =>
  handoff.error?.message ?? (handoff.summary.trim() === "" ? "The session failed." : handoff.summary);

/** The comment an event deserves beyond the status. */
export const answerOf = (body: SessionEventBody): Option.Option<string> => {
  switch (body._tag) {
    case "Message":
      return Option.some(body.text);
    case "TurnCompleted":
      return Option.some(body.isError ? `**The turn failed.**\n\n${body.text}` : body.text);
    case "Failed":
      return Option.some(`**The session failed.**\n\n${failureText(body.handoff)}`);
    case "AuthRequired":
      // The link is the requester's own, and a comment is everyone's.
      return Option.some(
        `Sortie needs ${safeMarkdown(oneLine(body.providerName))} credentials to continue. Its owner adds them in Sortie's own settings; the link is not posted here.`,
      );
    default:
      return Option.none();
  }
};

export interface CheckOutcome {
  readonly conclusion: CheckConclusion;
  readonly title: string;
  readonly summary: string;
  /** Where the work ended up, when it was pushed. */
  readonly pushedSha: string | null;
}

/** How a finished session reads as a check run. */
export const checkOutcome = (body: SessionEventBody): Option.Option<CheckOutcome> => {
  if (body._tag !== "Completed" && body._tag !== "Failed" && body._tag !== "Stopped") return Option.none();
  const { handoff } = body;
  const conclusion = ((): CheckConclusion => {
    if (body._tag === "Stopped") return "cancelled";
    if (handoff.outcome === "timed_out") return "timed_out";
    if (handoff.outcome === "needs_input") return "action_required";
    return body._tag === "Completed" ? "success" : "failure";
  })();
  return Option.some({
    conclusion,
    title: conclusion === "success" ? "Completed" : oneLine(handoff.error?.message ?? handoff.outcome.replace(/_/g, " "), 120),
    summary: safeMarkdown(body._tag === "Failed" ? failureText(handoff) : handoff.summary.trim() === "" ? outcomeNote(handoff) : handoff.summary),
    pushedSha: handoff.pushed ? handoff.headSha : null,
  });
};
