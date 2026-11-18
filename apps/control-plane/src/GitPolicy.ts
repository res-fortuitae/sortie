/**
 * Pure policy for the git smart-HTTP proxy: route parsing, credential
 * extraction, repo scoping and ref-update checks.
 */
import { PktLine } from "@lca/core";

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
  let decoded: string;
  try {
    decoded = atob(encoded);
  } catch {
    return undefined;
  }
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
  | { readonly ok: true; readonly updates: ReadonlyArray<PktLine.RefUpdate> }
  | { readonly ok: false; readonly reason: string };

/** Inspect a (decompressed) receive-pack body against the session branch. */
export const decidePush = (body: Uint8Array, branch: string, maxBytes: number): PushDecision => {
  if (body.byteLength > maxBytes) {
    return { ok: false, reason: `push is larger than the ${Math.floor(maxBytes / (1024 * 1024))} MiB limit` };
  }
  let updates: ReadonlyArray<PktLine.RefUpdate>;
  try {
    updates = PktLine.parseReceivePackCommands(body);
  } catch (error) {
    return { ok: false, reason: `malformed push: ${error instanceof Error ? error.message : String(error)}` };
  }
  const reason = PktLine.checkPush(updates, { allowedRef: `refs/heads/${branch}` });
  return reason === undefined ? { ok: true, updates } : { ok: false, reason };
};

/**
 * A rejection git prints verbatim: a `text/plain` body is shown as
 * `remote: …` lines by git's HTTP transport.
 */
export const rejectionBody = (reason: string): string => `agent git proxy: ${reason}\n`;

/** Request headers forwarded upstream (hop-by-hop + credentials dropped). */
export const upstreamGitHeaders = (incoming: Headers, authorization: string): Headers => {
  const out = new Headers();
  for (const name of ["content-type", "content-encoding", "accept", "git-protocol", "user-agent"]) {
    const value = incoming.get(name);
    if (value !== null) out.set(name, value);
  }
  out.set("authorization", authorization);
  return out;
};
