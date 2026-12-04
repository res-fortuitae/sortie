/**
 * GitHub webhook verification and decoding. The payload fields read here are
 * checked against GitHub's published webhook schemas in the tests.
 */
import { Crypto, InvalidWebhook } from "@sortie/core";
import type { InboundRequest } from "@sortie/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const SOURCE = "github";
export const SIGNATURE_HEADER = "x-hub-signature-256";
export const EVENT_HEADER = "x-github-event";
export const DELIVERY_HEADER = "x-github-delivery";

const nullable = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));

const Account = Schema.Struct({ id: Schema.Int, login: Schema.String, type: Schema.optionalKey(Schema.String) });

const Envelope = Schema.Struct({
  action: Schema.String,
  sender: Account,
  repository: Schema.Struct({
    id: Schema.Int,
    name: Schema.String,
    full_name: Schema.String,
    private: Schema.Boolean,
    owner: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  }),
  /** Absent: not delivered through the App. */
  installation: Schema.optionalKey(Schema.Struct({ id: Schema.Int })),
});

const Issue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: nullable(Schema.String),
  html_url: Schema.String,
  user: Schema.NullOr(Account),
  /** Present when the issue is a pull request. */
  pull_request: Schema.optionalKey(Schema.Unknown),
  updated_at: Schema.optionalKey(Schema.String),
  comments: Schema.optionalKey(Schema.Int),
});

const PullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: nullable(Schema.String),
  html_url: Schema.String,
  user: Schema.NullOr(Account),
  updated_at: Schema.optionalKey(Schema.String),
  head: Schema.Struct({
    sha: Schema.String,
    ref: Schema.String,
    /** `null`: the fork was deleted. */
    repo: Schema.NullOr(Schema.Struct({ id: Schema.Int })),
  }),
});

const CommentFields = {
  id: Schema.Int,
  body: Schema.String,
  html_url: Schema.String,
  created_at: Schema.String,
  user: Schema.NullOr(Account),
};

const Label = Schema.Struct({ name: Schema.String });

export const IssueCommentPayload = Schema.Struct({
  ...Envelope.fields,
  issue: Issue,
  comment: Schema.Struct({
    ...CommentFields,
    /** Set when an app wrote the comment, even with a person's token. */
    performed_via_github_app: nullable(Schema.Unknown),
  }),
});
export const ReviewCommentPayload = Schema.Struct({
  ...Envelope.fields,
  pull_request: PullRequest,
  comment: Schema.Struct({ ...CommentFields, path: Schema.String, diff_hunk: Schema.String }),
});
export const IssueLabeledPayload = Schema.Struct({ ...Envelope.fields, issue: Issue, label: Schema.optionalKey(Label) });
export const PullRequestLabeledPayload = Schema.Struct({ ...Envelope.fields, pull_request: PullRequest, label: Label });

export type IssueCommentPayload = typeof IssueCommentPayload.Type;
export type ReviewCommentPayload = typeof ReviewCommentPayload.Type;
export type IssueLabeledPayload = typeof IssueLabeledPayload.Type;
export type PullRequestLabeledPayload = typeof PullRequestLabeledPayload.Type;

export type GitHubWebhook =
  | { readonly _tag: "IssueComment"; readonly payload: IssueCommentPayload }
  | { readonly _tag: "ReviewComment"; readonly payload: ReviewCommentPayload }
  | { readonly _tag: "IssueLabeled"; readonly payload: IssueLabeledPayload }
  | { readonly _tag: "PullRequestLabeled"; readonly payload: PullRequestLabeledPayload };

const unauthenticated = (reason: string) => new InvalidWebhook({ reason, code: "unauthenticated" });
const malformed = (reason: string) => new InvalidWebhook({ reason, code: "malformed" });

/** `X-Hub-Signature-256`: HMAC-SHA256 of the raw body. */
export const verifySignature = (secret: string, request: InboundRequest): Effect.Effect<void, InvalidWebhook> =>
  Effect.gen(function* () {
    if (secret === "") return yield* unauthenticated("no webhook secret is configured");
    const signature = /^sha256=([0-9a-f]{64})$/.exec(request.headers.get(SIGNATURE_HEADER) ?? "")?.[1];
    if (signature === undefined) return yield* unauthenticated("missing or malformed X-Hub-Signature-256 header");
    if (!(yield* Crypto.verifyHmacSha256Hex(secret, request.body, signature))) return yield* unauthenticated("bad signature");
  });

const parse = <T>(what: string, codec: Schema.ConstraintCodec<T, unknown>, body: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(codec))(body).pipe(
    Effect.mapError((error) => malformed(`malformed ${what}: ${error.message}`)),
  );

const Action = Schema.Struct({ action: Schema.optionalKey(Schema.String) });

/** A verified webhook; `None` for every event and action that is not a trigger. */
export const decodeWebhook = (
  secret: string,
  request: InboundRequest,
): Effect.Effect<Option.Option<GitHubWebhook>, InvalidWebhook> =>
  Effect.gen(function* () {
    yield* verifySignature(secret, request);
    const event = request.headers.get(EVENT_HEADER);
    if (event === null) return yield* malformed("missing X-GitHub-Event header");
    const { action } = yield* parse("webhook", Action, request.body);
    switch (`${event}.${action ?? ""}`) {
      case "issue_comment.created":
        return Option.some({ _tag: "IssueComment", payload: yield* parse("issue_comment", IssueCommentPayload, request.body) });
      case "pull_request_review_comment.created":
        return Option.some({
          _tag: "ReviewComment",
          payload: yield* parse("pull_request_review_comment", ReviewCommentPayload, request.body),
        });
      case "issues.labeled":
        return Option.some({ _tag: "IssueLabeled", payload: yield* parse("issues", IssueLabeledPayload, request.body) });
      case "pull_request.labeled":
        return Option.some({
          _tag: "PullRequestLabeled",
          payload: yield* parse("pull_request", PullRequestLabeledPayload, request.body),
        });
      default:
        return Option.none();
    }
  });
