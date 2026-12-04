import * as Schema from "effect/Schema";

export const GitHubErrorKind = Schema.Literals([
  /** The App's own settings are unusable. */
  "configuration",
  "transport",
  "timeout",
  "rate_limited",
  "unauthorized",
  "forbidden",
  "not_found",
  "invalid",
  "server",
  "unexpected_response",
]);
export type GitHubErrorKind = typeof GitHubErrorKind.Type;

const RETRYABLE: ReadonlySet<GitHubErrorKind> = new Set(["transport", "timeout", "rate_limited", "server"]);

export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHubError", {
  operation: Schema.String,
  kind: GitHubErrorKind,
  message: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  /** Set when GitHub said (or documents) how long to wait. */
  retryAfterMs: Schema.optionalKey(Schema.Finite),
}) {
  /** The same call may succeed later. A 403 that is a rate limit is; one that is a permission is not. */
  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}

/** GitHub: without other guidance, wait at least a minute on a secondary limit. */
const SECONDARY_LIMIT_WAIT_MS = 60_000;

const number = (value: string | undefined): number | undefined =>
  value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;

/**
 * Milliseconds to wait, when the response is a rate limit (primary: no requests
 * remaining; secondary: `retry-after` or a message saying so); else `undefined`.
 */
export const rateLimitWait = (
  status: number,
  headers: Readonly<Record<string, string | undefined>>,
  message: string,
  now: number,
): number | undefined => {
  if (status !== 403 && status !== 429) return undefined;
  const retryAfter = number(headers["retry-after"]);
  if (retryAfter !== undefined) return retryAfter * 1000;
  const reset = number(headers["x-ratelimit-reset"]);
  if (headers["x-ratelimit-remaining"] === "0" && reset !== undefined) return Math.max(1000, reset * 1000 - now);
  return status === 429 || /rate limit/i.test(message) ? SECONDARY_LIMIT_WAIT_MS : undefined;
};

const kindOf = (status: number): GitHubErrorKind => {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 410) return "not_found";
  return status >= 500 ? "server" : "invalid";
};

/** How a call that answered with an error failed. */
export const responseError = (
  operation: string,
  response: { readonly status: number; readonly headers: Readonly<Record<string, string | undefined>> },
  message: string,
  now: number,
): GitHubError => {
  const wait = rateLimitWait(response.status, response.headers, message, now);
  return new GitHubError({
    operation,
    kind: wait === undefined ? kindOf(response.status) : "rate_limited",
    status: response.status,
    message: `GitHub responded ${response.status}: ${message}`,
    ...(wait === undefined ? {} : { retryAfterMs: wait }),
  });
};
