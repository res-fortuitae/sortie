/**
 * Build and sign the GitHub App webhooks that trigger sessions, as GitHub
 * delivers them: `X-Hub-Signature-256` = `sha256=` + hex HMAC-SHA256 of the raw
 * body. Payloads are validated against GitHub's webhook schemas in
 * `test/github-webhook.contract.test.ts`.
 */
import * as Effect from "effect/Effect";
import { Crypto } from "@sortie/core";
import { randomUuid } from "./http.ts";
import { sendWith, type SignedWebhook } from "./send.ts";
import { issueComment, label, pullRequest, repository, reviewComment, simpleUser, webhookIssue, type UserInfo } from "./github-shapes.ts";

export interface GitHubWebhookOptions {
  readonly owner?: string;
  readonly repo?: string;
  readonly repositoryId?: number;
  readonly isPrivate?: boolean;
  readonly installationId?: number | null;
  readonly sender?: UserInfo;
  readonly number?: number;
  readonly title?: string;
  readonly body?: string | null;
  /** Who opened the issue or pull request. */
  readonly author?: UserInfo;
  readonly createdAt?: string;
}

export interface CommentOptions extends GitHubWebhookOptions {
  readonly text: string;
  readonly commentId?: number;
  readonly onPullRequest?: boolean;
  readonly commentCount?: number;
  /** The comment was written by an app with the sender's token. */
  readonly viaApp?: boolean;
  readonly action?: "created" | "edited" | "deleted";
}

export interface PullOptions extends GitHubWebhookOptions {
  readonly headRef?: string;
  readonly headSha?: string;
  /** `null`: the fork is gone. */
  readonly fork?: { readonly owner: string; readonly repositoryId: number } | null;
}

export interface GitHubEvent {
  readonly event: string;
  readonly payload: Record<string, unknown>;
}

const API = "https://api.github.com";
const WEB = "https://github.com";
export const DEFAULT_SENDER: UserInfo = { id: 1001, login: "octo-fake", type: "User" };
const DEFAULT_SHA = "0123456789abcdef0123456789abcdef01234567";

const resolve = (options: GitHubWebhookOptions) => {
  const owner: UserInfo = { id: 3001, login: options.owner ?? "acme", type: "Organization" };
  const name = options.repo ?? "sample";
  const id = options.repositoryId ?? 100001;
  const sender = options.sender ?? DEFAULT_SENDER;
  const installationId = options.installationId === undefined ? 50001 : options.installationId;
  return {
    owner,
    name,
    id,
    sender,
    number: options.number ?? 12,
    title: options.title ?? "Parser drops the last line",
    body: options.body === undefined ? "Steps to reproduce…" : options.body,
    author: options.author ?? sender,
    createdAt: options.createdAt ?? "2026-12-03T12:00:00Z",
    envelope: {
      repository: {
        ...repository(API, WEB, owner, name, id, "main", options.isPrivate ?? true),
        allow_forking: true,
        is_template: false,
        web_commit_signoff_required: false,
      },
      sender: simpleUser(API, WEB, sender),
      ...(installationId === null ? {} : { installation: { id: installationId, node_id: btoa(`Installation:${installationId}`) } }),
    },
  };
};

const pullOf = (options: PullOptions) => {
  const r = resolve(options);
  const head = { ref: options.headRef ?? "feature", sha: options.headSha ?? DEFAULT_SHA };
  const fork = options.fork;
  return {
    ...r,
    sha: head.sha,
    pull: {
      ...pullRequest(API, WEB, {
        id: 900000 + r.number,
        number: r.number,
        state: "open",
        title: r.title,
        body: r.body ?? "",
        draft: false,
        createdAt: r.createdAt,
        author: r.author,
        owner: r.owner,
        repo: r.name,
        repoId: r.id,
        head: {
          ...head,
          ...(fork === undefined
            ? {}
            : {
                repo:
                  fork === null
                    ? null
                    : { owner: { id: 4001, login: fork.owner, type: "User" as const }, name: r.name, id: fork.repositoryId },
              }),
        },
        base: { ref: "main", sha: DEFAULT_SHA },
      }),
      assignee: null,
    },
  };
};

export const issueCommentEvent = (options: CommentOptions): GitHubEvent => {
  const r = resolve(options);
  const commentId = options.commentId ?? 555;
  return {
    event: "issue_comment",
    payload: {
      action: options.action ?? "created",
      issue: webhookIssue(API, WEB, {
        ...r,
        comments: options.commentCount ?? 1,
        labels: [],
        isPullRequest: options.onPullRequest ?? false,
      }),
      comment: {
        ...issueComment(API, WEB, {
          ...r,
          commentId,
          issueNumber: r.number,
          body: options.text,
          author: r.sender,
          updatedAt: r.createdAt,
        }),
        ...(options.viaApp === true ? { performed_via_github_app: appJson(r.owner) } : {}),
      },
      ...(options.action === "edited" ? { changes: { body: { from: "before" } } } : {}),
      ...r.envelope,
    },
  };
};

const appJson = (owner: UserInfo) => ({
  id: 42,
  node_id: btoa("App:42"),
  slug: "some-app",
  owner: simpleUser(API, WEB, owner),
  name: "Some App",
  description: null,
  external_url: "https://example.com",
  html_url: `${WEB}/apps/some-app`,
  created_at: "2020-01-01T00:00:00Z",
  updated_at: "2020-01-01T00:00:00Z",
  permissions: { issues: "write" },
  events: [],
});

export const reviewCommentEvent = (
  options: PullOptions & { readonly text: string; readonly commentId?: number; readonly path?: string; readonly diffHunk?: string },
): GitHubEvent => {
  const { pull, ...r } = pullOf(options);
  return {
    event: "pull_request_review_comment",
    payload: {
      action: "created",
      comment: reviewComment(API, WEB, {
        ...r,
        commentId: options.commentId ?? 556,
        issueNumber: r.number,
        body: options.text,
        author: r.sender,
        updatedAt: r.createdAt,
        path: options.path ?? "src/parser.ts",
        diffHunk: options.diffHunk ?? "@@ -1 +1 @@\n-old\n+new",
        commitSha: r.sha,
      }),
      pull_request: pull,
      ...r.envelope,
    },
  };
};

export const issueLabeledEvent = (options: GitHubWebhookOptions & { readonly label: string }): GitHubEvent => {
  const r = resolve(options);
  return {
    event: "issues",
    payload: {
      action: "labeled",
      issue: webhookIssue(API, WEB, { ...r, comments: 0, labels: [options.label], isPullRequest: false }),
      label: label(API, r, options.label),
      ...r.envelope,
    },
  };
};

export const pullRequestLabeledEvent = (options: PullOptions & { readonly label: string }): GitHubEvent => {
  const { pull, ...r } = pullOf(options);
  return {
    event: "pull_request",
    payload: { action: "labeled", number: r.number, pull_request: pull, label: label(API, r, options.label), ...r.envelope },
  };
};

export const pingEvent = (): GitHubEvent => ({
  event: "ping",
  payload: {
    zen: "Keep it logically awesome.",
    hook_id: 1,
    hook: {
      type: "App",
      id: 1,
      name: "web",
      active: true,
      events: ["issue_comment"],
      config: { content_type: "json", insecure_ssl: "0", url: "https://worker.test/hooks/github" },
      created_at: "2026-12-03T12:00:00Z",
      updated_at: "2026-12-03T12:00:00Z",
      app_id: 42,
    },
  },
});

export type SignedGitHubWebhook = SignedWebhook;

export const signGitHubWebhook = (secret: string, { event, payload }: GitHubEvent): Effect.Effect<SignedWebhook> =>
  Effect.gen(function* () {
    const body = JSON.stringify(payload);
    return {
      body,
      headers: {
        "content-type": "application/json",
        "user-agent": "GitHub-Hookshot/fake",
        "x-github-delivery": yield* randomUuid,
        "x-github-event": event,
        "x-github-hook-id": "1",
        "x-hub-signature-256": `sha256=${yield* Crypto.hmacSha256Hex(secret, body)}`,
      },
    };
  });

// For code that is not an effect.
export const signedGitHubWebhook = (secret: string, event: GitHubEvent): Promise<SignedWebhook> =>
  Effect.runPromise(signGitHubWebhook(secret, event));
export const sendGitHubWebhook = (url: string, secret: string, event: GitHubEvent): Promise<Response> =>
  sendWith(signGitHubWebhook(secret, event), url);
