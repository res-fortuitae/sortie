/**
 * GitHub App user-to-server OAuth: documented shapes. These endpoints live on
 * github.com, not api.github.com, and are NOT in the REST OpenAPI description,
 * so this fixture transcribes GitHub's docs (fetched 2026-11-18):
 *
 * [gen]   https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app
 * [ref]   https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens
 * [err]   https://docs.github.com/en/apps/oauth-apps/maintaining-oauth-apps/troubleshooting-oauth-app-access-token-request-errors
 *
 * Test-only (not exported from `src/index.ts`); shared by `packages/github`
 * tests and the fake GitHub tests in `apps/fakes` as `@sortie/github/testing/OAuthDocs`.
 */

export const AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";

/**
 * [gen] "client_id: Required"; redirect_uri, state, code_challenge,
 * code_challenge_method: "Strongly recommended"; scope, login, allow_signup,
 * prompt: "Optional".
 */
export const AUTHORIZE_PARAMS: ReadonlyArray<string> = [
  "client_id",
  "redirect_uri",
  "state",
  "scope",
  "code_challenge",
  "code_challenge_method",
  "login",
  "allow_signup",
  "prompt",
];
export const AUTHORIZE_REQUIRED: ReadonlyArray<string> = ["client_id"];

/**
 * [gen] client_id, client_secret, code: "Required"; redirect_uri ("must match
 * one of the URLs you provided as a Callback URL"), code_verifier,
 * repository_id: optional.
 */
export const EXCHANGE_PARAMS: ReadonlyArray<string> = ["client_id", "client_secret", "code", "redirect_uri", "code_verifier", "repository_id"];
export const EXCHANGE_REQUIRED: ReadonlyArray<string> = ["client_id", "client_secret", "code"];

/**
 * [ref] client_id: "Required"; client_secret: "Required unless the user access
 * token was generated using the device flow"; grant_type: "Required. The value
 * must be refresh_token"; refresh_token: "Required".
 */
export const REFRESH_PARAMS: ReadonlyArray<string> = ["client_id", "client_secret", "grant_type", "refresh_token"];
export const REFRESH_REQUIRED: ReadonlyArray<string> = ["client_id", "client_secret", "grant_type", "refresh_token"];

/**
 * [gen]/[ref] response parameters (identical for exchange and refresh):
 *   access_token  — "starts with ghu_"
 *   expires_in    — "will always be 28800 (8 hours)"
 *   refresh_token — "starts with ghr_"
 *   refresh_token_expires_in — "will always be 15897600 (6 months)"
 *   scope         — "will always be an empty string"
 *   token_type    — "will always be bearer"
 */
export interface TokenResponse {
  readonly access_token: string;
  readonly expires_in: number;
  readonly refresh_token: string;
  readonly refresh_token_expires_in: number;
  readonly scope: string;
  readonly token_type: string;
}

export const successResponse = (): TokenResponse => ({
  access_token: "ghu_16C7e42F292c6912E7710c838347Ae178B4a",
  expires_in: 28800,
  refresh_token: "ghr_1B4a2e77838347a7E420ce178F2E7c6912E169246c34E1ccbF66C46812d16D5B1A9Dc86A1498",
  refresh_token_expires_in: 15897600,
  scope: "",
  token_type: "bearer",
});

/** Validates a token response against the documented constants. Returns errors. */
export const checkTokenResponse = (body: unknown): string[] => {
  const errors: string[] = [];
  const b = body as Partial<Record<keyof TokenResponse, unknown>>;
  if (typeof b.access_token !== "string" || !b.access_token.startsWith("ghu_")) errors.push("access_token must start with ghu_");
  if (b.expires_in !== 28800) errors.push(`expires_in must be 28800, got ${String(b.expires_in)}`);
  if (typeof b.refresh_token !== "string" || !b.refresh_token.startsWith("ghr_")) errors.push("refresh_token must start with ghr_");
  if (b.refresh_token_expires_in !== 15897600) {
    errors.push(`refresh_token_expires_in must be 15897600, got ${String(b.refresh_token_expires_in)}`);
  }
  if (b.scope !== "") errors.push("scope must be an empty string");
  if (b.token_type !== "bearer") errors.push("token_type must be bearer");
  return errors;
};

export interface ErrorResponse {
  readonly error: string;
  readonly error_description: string;
  readonly error_uri: string;
}

/**
 * [err] verbatim. The docs do not state the HTTP status; in practice these
 * come back as HTTP 200 with this body (the client must check `error`).
 */
export const ERROR_RESPONSES: ReadonlyArray<ErrorResponse> = [
  {
    error: "incorrect_client_credentials",
    error_description: "The client_id and/or client_secret passed are incorrect.",
    error_uri: "/apps/managing-oauth-apps/troubleshooting-oauth-app-access-token-request-errors/#incorrect-client-credentials",
  },
  {
    error: "redirect_uri_mismatch",
    error_description: "The redirect_uri MUST match the registered callback URL for this application.",
    error_uri: "/apps/managing-oauth-apps/troubleshooting-authorization-request-errors/#redirect-uri-mismatch2",
  },
  {
    error: "bad_verification_code",
    error_description: "The code passed is incorrect or expired.",
    error_uri: "/apps/managing-oauth-apps/troubleshooting-oauth-app-access-token-request-errors/#bad-verification-code",
  },
  {
    error: "unverified_user_email",
    error_description: "The user must have a verified primary email.",
    error_uri: "/apps/managing-oauth-apps/troubleshooting-oauth-app-access-token-request-errors/#unverified_user_email",
  },
];
