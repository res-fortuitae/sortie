/** The fake's webhook payloads validated against GitHub's published webhook schemas. */
import { describe, expect, test } from "bun:test";
import { loadGitHubOpenApiSubset, validate } from "@sortie/github/testing/OpenApi";
import {
  issueCommentEvent,
  issueLabeledEvent,
  pingEvent,
  pullRequestLabeledEvent,
  reviewCommentEvent,
  type GitHubEvent,
} from "../src/index.ts";

const doc = await loadGitHubOpenApiSubset();

const cases: ReadonlyArray<readonly [name: string, schema: string, event: GitHubEvent]> = [
  ["issue comment", "webhook-issue-comment-created", issueCommentEvent({ text: "/sortie coder fix" })],
  ["pull request comment by an app", "webhook-issue-comment-created", issueCommentEvent({ text: "x", onPullRequest: true, viaApp: true })],
  ["review comment", "webhook-pull-request-review-comment-created", reviewCommentEvent({ text: "/sortie reviewer" })],
  [
    "review comment, head in a fork",
    "webhook-pull-request-review-comment-created",
    reviewCommentEvent({ text: "x", fork: { owner: "eve", repositoryId: 5 } }),
  ],
  ["review comment, fork gone", "webhook-pull-request-review-comment-created", reviewCommentEvent({ text: "x", fork: null })],
  ["issue label", "webhook-issues-labeled", issueLabeledEvent({ label: "agent:coder" })],
  ["pull request label", "webhook-pull-request-labeled", pullRequestLabeledEvent({ label: "agent:reviewer" })],
  ["ping", "webhook-ping", pingEvent()],
];

describe("fake GitHub webhooks", () => {
  for (const [name, schema, event] of cases) {
    test(name, () => {
      expect(validate(doc, { $ref: `#/components/schemas/${schema}` }, event.payload)).toEqual([]);
    });
  }
});
