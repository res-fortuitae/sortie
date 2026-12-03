/** Pure: from a decoded webhook to who triggered what, where, and the events it means. */
import type { InboundEvent, SessionStarted, TriggerActor } from "@sortie/core";
import type { InstalledRepo, ReactionTarget } from "@sortie/github";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { labelAgent, parseCommand, type Command } from "./Command.ts";
import { renderUntrusted, type UntrustedText } from "./Untrusted.ts";
import { SOURCE, type GitHubWebhook } from "./Webhook.ts";

export interface Head {
  readonly sha: string;
  readonly ref: string;
  readonly repositoryId: number | null;
}

export interface Trigger {
  readonly repo: InstalledRepo;
  readonly fullName: string;
  readonly actor: Extract<TriggerActor, { readonly source: "github" }>;
  readonly login: string;
  /** Written by an app holding a person's token: never an instruction. */
  readonly viaApp: boolean;
  readonly command: Command;
  readonly thread: {
    readonly kind: "issue" | "pull request";
    readonly number: number;
    readonly title: string;
    readonly body: string;
    readonly authorId: number | null;
    readonly authorLogin: string | null;
    readonly url: string;
    /** Absent on an issue, and on a comment whose payload does not carry it. */
    readonly head?: Head;
    readonly commentCount?: number;
  };
  /** The same for every delivery of this trigger. */
  readonly messageId?: string;
  /** Epoch ms, GitHub's clock. */
  readonly at?: number;
  /** The comment that triggered it; absent for a label. */
  readonly comment?: { readonly id: number; readonly url: string; readonly review: boolean };
  readonly code?: { readonly path: string; readonly diffHunk: string };
}

const threadOfPull = (pull: Extract<GitHubWebhook, { _tag: "ReviewComment" }>["payload"]["pull_request"]): Trigger["thread"] => ({
  kind: "pull request",
  number: pull.number,
  title: pull.title,
  body: pull.body ?? "",
  authorId: pull.user?.id ?? null,
  authorLogin: pull.user?.login ?? null,
  url: pull.html_url,
  head: { sha: pull.head.sha, ref: pull.head.ref, repositoryId: pull.head.repo?.id ?? null },
});

const threadOfIssue = (issue: Extract<GitHubWebhook, { _tag: "IssueComment" }>["payload"]["issue"]): Trigger["thread"] => ({
  kind: issue.pull_request === undefined || issue.pull_request === null ? "issue" : "pull request",
  number: issue.number,
  title: issue.title,
  body: issue.body ?? "",
  authorId: issue.user?.id ?? null,
  authorLogin: issue.user?.login ?? null,
  url: issue.html_url,
  ...(issue.comments === undefined ? {} : { commentCount: issue.comments }),
});

const labelCommand = (label: string | undefined): Command =>
  Option.match(
    Option.flatMap(Option.fromUndefinedOr(label), labelAgent),
    { onNone: (): Command => ({ _tag: "Ignore" }), onSome: (agent): Command => ({ _tag: "Run", agent: Option.some(agent), text: "" }) },
  );

/** Labelled again later, the thread asks again. */
const labelMessage = (label: string | undefined, at: string | undefined) =>
  label === undefined || at === undefined ? {} : { messageId: `label:${label}:${at}`, ...timeOf(at) };

const timeOf = (date: string) => {
  const at = Date.parse(date);
  return Number.isNaN(at) ? {} : { at };
};

/** `None`: not delivered through an installation of the App, or from an account that is not a person. */
export const toTrigger = (webhook: GitHubWebhook): Option.Option<Trigger> => {
  const { payload } = webhook;
  const { repository, sender, installation } = payload;
  if (installation === undefined || repository.owner === null) return Option.none();
  const base = {
    repo: {
      installationId: installation.id,
      repositoryId: repository.id,
      owner: repository.owner.login,
      name: repository.name,
    },
    fullName: repository.full_name,
    actor: {
      source: SOURCE,
      userId: String(sender.id),
      repositoryId: String(repository.id),
      installationId: String(installation.id),
      isPrivate: repository.private,
      isBot: sender.type !== "User",
    },
    login: sender.login,
  } as const;
  switch (webhook._tag) {
    case "IssueComment": {
      const { comment, issue } = webhook.payload;
      if (comment.user?.id !== sender.id) return Option.none();
      return Option.some({
        ...base,
        viaApp: comment.performed_via_github_app !== undefined && comment.performed_via_github_app !== null,
        command: parseCommand(comment.body),
        thread: threadOfIssue(issue),
        messageId: `comment:${comment.id}`,
        ...timeOf(comment.created_at),
        comment: { id: comment.id, url: comment.html_url, review: false },
      });
    }
    case "ReviewComment": {
      const { comment, pull_request } = webhook.payload;
      if (comment.user?.id !== sender.id) return Option.none();
      return Option.some({
        ...base,
        viaApp: false,
        command: parseCommand(comment.body),
        thread: threadOfPull(pull_request),
        messageId: `review-comment:${comment.id}`,
        ...timeOf(comment.created_at),
        comment: { id: comment.id, url: comment.html_url, review: true },
        code: { path: comment.path, diffHunk: comment.diff_hunk },
      });
    }
    case "IssueLabeled":
      return Option.some({
        ...base,
        viaApp: false,
        command: labelCommand(webhook.payload.label?.name),
        ...labelMessage(webhook.payload.label?.name, webhook.payload.issue.updated_at),
        thread: threadOfIssue(webhook.payload.issue),
      });
    case "PullRequestLabeled":
      return Option.some({
        ...base,
        viaApp: false,
        command: labelCommand(webhook.payload.label.name),
        ...labelMessage(webhook.payload.label.name, webhook.payload.pull_request.updated_at),
        thread: threadOfPull(webhook.payload.pull_request),
      });
  }
};

/** The head is in another repository (or in one that is gone). */
export const isFork = (trigger: Trigger, head: Head): boolean => head.repositoryId !== trigger.repo.repositoryId;

const IntString = Schema.FiniteFromString.check(Schema.isInt());

/** What `SessionStarted.meta` carries back to the reporter. */
export const Meta = Schema.Struct({
  installationId: IntString,
  repositoryId: IntString,
  owner: Schema.String,
  name: Schema.String,
  number: IntString,
  /** Head of the pull request the session was started on. */
  headSha: Schema.optionalKey(Schema.String),
  commentId: Schema.optionalKey(IntString),
  review: Schema.optionalKey(Schema.Literal("true")),
  commentCount: Schema.optionalKey(IntString),
});
export type Meta = typeof Meta.Type;

export const repoOf = (meta: Meta): InstalledRepo => ({
  installationId: meta.installationId,
  repositoryId: meta.repositoryId,
  owner: meta.owner,
  name: meta.name,
});

export const reactionTarget = (meta: Meta): ReactionTarget => {
  if (meta.commentId === undefined) return { _tag: "Issue", number: meta.number };
  return { _tag: meta.review === "true" ? "ReviewComment" : "IssueComment", commentId: meta.commentId };
};

/** One session per issue or pull request. */
export const sessionRef = (trigger: Trigger) => ({
  source: SOURCE,
  tenantId: String(trigger.repo.installationId),
  externalSessionId: `${trigger.repo.repositoryId}#${trigger.thread.number}`,
});

const requester = (trigger: Trigger) => ({ id: trigger.actor.userId, name: trigger.login });

const commentedCode = (code: NonNullable<Trigger["code"]>): UntrustedText => ({
  source: `commented code in ${code.path}`,
  author: null,
  text: code.diffHunk,
});

const start = (trigger: Trigger, run: Extract<Command, { _tag: "Run" }>, head: Head | undefined): SessionStarted => {
  const { thread, comment, code, repo } = trigger;
  const own = thread.authorId !== null && String(thread.authorId) === trigger.actor.userId;
  const name = `${thread.kind} ${trigger.fullName}#${thread.number}`;
  // A label carries no text: the issue itself is the instruction when its author set the label.
  const instruction = run.text !== "" ? run.text : comment === undefined && own ? thread.body.trim() : "";
  const context: ReadonlyArray<UntrustedText> = [
    { source: `${thread.kind} title`, author: thread.authorLogin, text: thread.title },
    { source: `${thread.kind} description`, author: thread.authorLogin, text: thread.body },
    ...(code === undefined ? [] : [commentedCode(code)]),
  ];
  return {
    _tag: "SessionStarted",
    ...sessionRef(trigger),
    requester: requester(trigger),
    task: {
      title: own ? thread.title : name,
      body: instruction !== "" ? instruction : `Work on the ${name}. It is described in the context.`,
      context: renderUntrusted(context),
      url: comment?.url ?? thread.url,
      identifier: `gh-${thread.number}`,
    },
    hints: {
      ...(Option.isSome(run.agent) ? { agent: run.agent.value } : {}),
      repository: trigger.fullName,
      ...(head === undefined ? {} : { baseBranch: head.ref }),
    },
    meta: {
      installationId: String(repo.installationId),
      repositoryId: String(repo.repositoryId),
      owner: repo.owner,
      name: repo.name,
      number: String(thread.number),
      ...(head === undefined ? {} : { headSha: head.sha }),
      ...(comment === undefined ? {} : { commentId: String(comment.id) }),
      ...(comment?.review === true ? { review: "true" } : {}),
      ...(thread.commentCount === undefined ? {} : { commentCount: String(thread.commentCount) }),
    },
    ...asked(trigger),
  };
};

/** Which message asked, and when. */
const asked = ({ messageId, at }: Trigger) => ({
  ...(messageId === undefined ? {} : { messageId }),
  ...(at === undefined ? {} : { at }),
});

/** `head`: of the pull request, once known to be in this repository. */
export const toEvents = (trigger: Trigger, head: Head | undefined): ReadonlyArray<InboundEvent> => {
  const { command } = trigger;
  switch (command._tag) {
    case "Run":
      return [start(trigger, command, head)];
    case "Stop":
      return [{ _tag: "StopRequested", ...sessionRef(trigger), author: requester(trigger), ...asked(trigger) }];
    case "Prompt":
      return [
        {
          _tag: "UserPrompted",
          ...sessionRef(trigger),
          author: requester(trigger),
          body: [command.text, ...(trigger.code === undefined ? [] : [renderUntrusted([commentedCode(trigger.code)])])].join("\n\n"),
          ...asked(trigger),
        },
      ];
    case "Ignore":
      return [];
  }
};
