/**
 * Pure policy for the git smart-HTTP proxy: route parsing, credential
 * extraction, repo scoping and ref-update checks.
 */
import { PktLine } from "@sortie/core";
import * as Encoding from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

export type GitOperation = "info-refs" | "upload-pack" | "receive-pack";
export type GitService = "git-upload-pack" | "git-receive-pack";

export interface GitRoute {
  readonly sessionKey: string;
  readonly owner: string;
  readonly name: string;
  readonly operation: GitOperation;
  /** Upstream path suffix after `<owner>/<name>.git`. */
  readonly suffix: string;
}

const ROUTE = /^\/git\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

export const parseGitRoute = (pathname: string): GitRoute | undefined => {
  const match = ROUTE.exec(pathname);
  if (!match) return undefined;
  const [, sessionKey, owner, name, suffix] = match;
  if (!sessionKey || !owner || !name || !suffix) return undefined;
  if (owner.startsWith(".") || name.startsWith(".")) return undefined;
  const operation: GitOperation =
    suffix === "info/refs" ? "info-refs" : suffix === "git-upload-pack" ? "upload-pack" : "receive-pack";
  return { sessionKey, owner, name, operation, suffix };
};

/** The service a request uses (`info/refs?service=…` or the POST path). */
export const gitService = (route: GitRoute, search: URLSearchParams): GitService | undefined => {
  if (route.operation === "upload-pack") return "git-upload-pack";
  if (route.operation === "receive-pack") return "git-receive-pack";
  const service = search.get("service");
  return service === "git-upload-pack" || service === "git-receive-pack" ? service : undefined;
};

/** The password of an HTTP Basic `Authorization` header. */
export const basicPassword = (authorization: string | undefined): string | undefined => {
  if (!authorization) return undefined;
  const [scheme, encoded] = authorization.trim().split(/\s+/, 2);
  if (!scheme || scheme.toLowerCase() !== "basic" || !encoded) return undefined;
  const decoded = Option.getOrUndefined(Result.getSuccess(Encoding.decodeString(encoded)));
  if (decoded === undefined) return undefined;
  const colon = decoded.indexOf(":");
  if (colon === -1) return undefined;
  const password = decoded.slice(colon + 1);
  return password.length > 0 ? password : undefined;
};

export const basicAuthorization = (username: string, password: string): string =>
  `Basic ${btoa(`${username}:${password}`)}`;

export const sameRepo = (
  route: Pick<GitRoute, "owner" | "name">,
  repo: { readonly owner: string; readonly name: string },
): boolean =>
  route.owner.toLowerCase() === repo.owner.toLowerCase() && route.name.toLowerCase() === repo.name.toLowerCase();

export type PushDecision =
  | { readonly ok: true; readonly updates: ReadonlyArray<PktLine.RefUpdate>; readonly capabilities: ReadonlyArray<string> }
  | {
      readonly ok: false;
      readonly reason: string;
      /**
       * The parsed commands, with a per-ref rejection, when the body could be
       * parsed — what a protocol-level rejection ({@link pushRejection}) needs.
       */
      readonly request?: {
        readonly capabilities: ReadonlyArray<string>;
        readonly refs: ReadonlyArray<PktLine.RefStatus>;
      };
    };

/** Shown for an allowed ref of a push that is refused as a whole. */
export const SIBLING_REJECTED = "push refused: another ref in this push is not allowed";

/** Whether `prefix` is all of the body git sends before a push it will send in chunks. */
export const isFlush = (prefix: Uint8Array): boolean =>
  prefix.byteLength === PktLine.FLUSH.length && new TextDecoder().decode(prefix) === PktLine.FLUSH;

/** A push names one ref: its commands are far smaller. */
export const MAX_COMMAND_BYTES = 256 * 1024;

/**
 * Whether a receive-pack body has to be read further to inspect its commands.
 * The pack behind them is never looked at.
 */
export const needsMore = (prefix: Uint8Array): boolean => {
  if (prefix.byteLength > MAX_COMMAND_BYTES) return false;
  let offset = 0;
  while (offset + 4 <= prefix.byteLength) {
    const header = new TextDecoder().decode(prefix.subarray(offset, offset + 4));
    const length = /^[0-9a-f]{4}$/i.test(header) ? Number.parseInt(header, 16) : 0;
    // A flush, or something the parser refuses.
    if (length < 4) return false;
    offset += length;
  }
  return true;
};

/** Inspect the start of a (decompressed) receive-pack body against the session branch. */
export const decidePush = (prefix: Uint8Array, branch: string): PushDecision => {
  const parsed = PktLine.parseReceivePackRequest(prefix);
  if (Result.isFailure(parsed)) return { ok: false, reason: `malformed push: ${parsed.failure.message}` };
  const { updates, capabilities } = parsed.success;
  const policy = { allowedRef: `refs/heads/${branch}` };
  const reason = PktLine.checkPush(updates, policy);
  if (reason === undefined) return { ok: true, updates, capabilities };
  // All refs are refused (git applies a push all-or-nothing from our side).
  const refs = updates.map((update) => ({
    ref: update.ref,
    rejection: PktLine.refRejection(update, policy) ?? SIBLING_REJECTED,
  }));
  return { ok: false, reason, request: { capabilities, refs } };
};

/**
 * A rejection git prints verbatim: a `text/plain` body is shown as
 * `remote: …` lines by git's HTTP transport (for `info/refs` requests; for
 * POSTs git only prints `RPC failed; HTTP <status>`).
 */
export const rejectionBody = (reason: string): string => `agent git proxy: ${reason}\n`;

export interface GitRejection {
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array;
}

/**
 * The response for a refused `git-receive-pack` POST. When the client asked
 * for `report-status`, answer HTTP 200 with a receive-pack result marking
 * every ref `ng <ref> <reason>` (and the reason on side-band 2 when
 * negotiated), so `git push` prints `! [remote rejected] <ref> (<reason>)`
 * and `remote: agent git proxy: <reason>`. Otherwise (unparseable body, or a
 * client that reads no status) fall back to a plain HTTP 403.
 */
export const pushRejection = (decision: Extract<PushDecision, { ok: false }>): GitRejection => {
  const result =
    decision.request && decision.request.refs.length > 0
      ? PktLine.receivePackResult({
          capabilities: decision.request.capabilities,
          refs: decision.request.refs,
          message: rejectionBody(decision.reason),
        })
      : undefined;
  if (result !== undefined) {
    return { status: 200, contentType: "application/x-git-receive-pack-result", body: result };
  }
  return {
    status: 403,
    contentType: "text/plain; charset=utf-8",
    body: new TextEncoder().encode(rejectionBody(decision.reason)),
  };
};

/** Request headers forwarded upstream (hop-by-hop + credentials dropped). */
export const upstreamGitHeaders = (
  incoming: Headers,
  authorization: string,
  /** The body is sent on inflated. */
  inflated = false,
): Headers => {
  const out = new Headers();
  for (const name of ["content-type", "content-encoding", "accept", "git-protocol", "user-agent"]) {
    const value = incoming.get(name);
    if (value !== null && !(inflated && name === "content-encoding")) out.set(name, value);
  }
  out.set("authorization", authorization);
  return out;
};
