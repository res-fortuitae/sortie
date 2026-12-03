/**
 * `/git/<sessionKey>/<owner>/<repo>.git/(info/refs|git-upload-pack|git-receive-pack)`
 *
 * The VM authenticates with HTTP Basic (password = session bearer). The proxy
 * asks the SessionDO who the bearer belongs to, scopes the request to the
 * session's repo, inspects pushes (only `refs/heads/<session branch>`, no
 * deletes, ≤ `Limits.maxPushBytes`; a refused push is answered in-protocol
 * with a receive-pack report-status so `git push` shows the reason), then forwards to GitHub with a real
 * token — the requester's user token if they linked GitHub, otherwise a
 * repo-scoped installation token — and streams the answer back.
 */
import { Limits, SessionKey } from "@sortie/core";
import type { GitHub } from "@sortie/github";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  basicAuthorization,
  basicPassword,
  decidePush,
  gitService,
  isPushProbe,
  parseGitRoute,
  pushRejection,
  rejectionBody,
  sameRepo,
  upstreamGitHeaders,
} from "./GitPolicy.ts";
import type { SessionLookup, TenantRpc } from "./Rpc.ts";
import { githubUserToken, type TenantLookup } from "./Tokens.ts";
import { gunzip, readBody, requestHeaders, requestUrl, forward } from "./Upstream.ts";

export interface GitProxyDeps {
  readonly sessions: SessionLookup;
  readonly tenants: TenantLookup;
  readonly http: HttpClient.HttpClient;
  readonly github: GitHub["Service"];
}

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  HttpServerResponse.text(body, { status, headers: { "cache-control": "no-store", ...headers } });

const unauthorized = () =>
  text(401, "authentication required\n", { "www-authenticate": 'Basic realm="agent-git", charset="UTF-8"' });

export const isGitPath = (pathname: string): boolean => pathname.startsWith("/git/");

/** Resolve the upstream token: the linked user's, else the installation's. */
const upstreamToken = (deps: GitProxyDeps, tenant: TenantRpc, requesterId: string, repo: { owner: string; name: string }) =>
  Effect.gen(function* () {
    const user = yield* githubUserToken(tenant, deps.github, requesterId);
    if (user) return user;
    const installation = yield* deps.github.installationToken(repo);
    return installation.token;
  });

export const handleGit = (deps: GitProxyDeps, request: HttpServerRequest) =>
  Effect.gen(function* () {
    const url = requestUrl(request);
    const route = parseGitRoute(url.pathname);
    if (!route) return text(404, "not a git route\n");
    const service = gitService(route, url.searchParams);
    if (!service) return text(400, "unsupported git service (smart HTTP only)\n");
    const method = route.operation === "info-refs" ? "GET" : "POST";
    if (request.method !== method) return text(405, "method not allowed\n");

    const token = basicPassword(request.headers["authorization"]);
    if (!token) return unauthorized();
    const grant = yield* deps.sessions(SessionKey.make(route.sessionKey)).authorize(token);
    if (!grant) return unauthorized();
    if (!sameRepo(route, grant.repo)) {
      return text(403, rejectionBody(`this session may only access ${grant.repo.owner}/${grant.repo.name}`));
    }

    const headers = requestHeaders(request);
    const read = yield* Effect.result(method === "POST" ? readBody(request, Limits.maxPushBytes) : Effect.succeed(undefined));
    if (read._tag === "Failure") return text(413, rejectionBody("request body too large"));
    const body = read.success;
    if (body !== undefined) {
      if (service === "git-receive-pack") {
        if (!grant.push) return text(403, rejectionBody(`agent ${grant.agent} may not push`));
        const inspected = headers.get("content-encoding")?.toLowerCase() === "gzip" ? yield* gunzip(body.slice(), Limits.maxPushBytes) : body;
        // Before a large push git asks whether it may: a lone flush, nothing to inspect.
        if (isPushProbe(inspected)) {
          return HttpServerResponse.empty({ status: 200, headers: { "cache-control": "no-store" } });
        }
        const decision = decidePush(inspected, grant.branch, Limits.maxPushBytes);
        if (!decision.ok) {
          yield* Effect.logWarning(`git push rejected for ${route.sessionKey}: ${decision.reason}`);
          const rejection = pushRejection(decision);
          return HttpServerResponse.uint8Array(rejection.body, {
            status: rejection.status,
            contentType: rejection.contentType,
            headers: { "cache-control": "no-store" },
          });
        }
      }
    }

    const tenant = deps.tenants(grant.source, grant.tenantId);
    const realToken = yield* upstreamToken(deps, tenant, grant.requesterId, grant.repo);
    const upstreamUrl = `${deps.github.gitRemote(grant.repo)}/${route.suffix}${url.search}`;
    return yield* forward(deps.http, {
      method,
      url: upstreamUrl,
      headers: upstreamGitHeaders(headers, basicAuthorization("x-access-token", realToken)),
      body,
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError("git proxy failed", cause).pipe(
        Effect.as(text(502, rejectionBody("upstream unavailable"))),
      ),
    ),
  );
