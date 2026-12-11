/**
 * `/git/<sessionKey>/<owner>/<repo>.git/(info/refs|git-upload-pack|git-receive-pack)`
 *
 * The VM authenticates with HTTP Basic (password = session bearer). The proxy
 * asks the session who the bearer belongs to, scopes the request to the
 * session's repo, inspects a push's commands (only `refs/heads/<session
 * branch>`, no deletes; a refused push is answered in-protocol with a
 * receive-pack report-status so `git push` shows the reason), then forwards to
 * GitHub with a real token (the requester's user token if they linked GitHub,
 * otherwise a repo-scoped installation token). Packs are streamed both ways,
 * at most `Limits.maxPushBytes` up.
 */
import { Limits, SessionKey } from "@sortie/core";
import { GitHub, GitHubApp } from "@sortie/github";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import {
  basicAuthorization,
  basicPassword,
  decidePush,
  gitService,
  isFlush,
  needsMore,
  parseGitRoute,
  pushRejection,
  rejectionBody,
  sameRepo,
  upstreamGitHeaders,
} from "./GitPolicy.ts";
import { BranchLeaseStore } from "./BranchLeases.ts";
import { type ProxyGrant, Sessions } from "./Rpc.ts";
import { githubUserToken } from "./Tokens.ts";
import {
  bodyStream,
  BodyTooLarge,
  BodyUnreadable,
  concat,
  forward,
  type Forwarded,
  gunzip,
  readBody,
  requestHeaders,
  requestUrl,
} from "./Upstream.ts";

/** A fetch names the commits it has and wants. */
const MAX_FETCH_BYTES = 8 * 1024 * 1024;

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  HttpServerResponse.text(body, { status, headers: { "cache-control": "no-store", ...headers } });

const unauthorized = () =>
  text(401, "authentication required\n", { "www-authenticate": 'Basic realm="agent-git", charset="UTF-8"' });

const tooLarge = text(413, rejectionBody("request body too large"));

export const isGitPath = (pathname: string): boolean => pathname.startsWith("/git/");

/** Resolve the upstream token: the linked user's, else the installation's. */
const upstreamToken = (grant: ProxyGrant) =>
  Effect.gen(function* () {
    const user = yield* githubUserToken(grant, grant.requesterId);
    if (user !== undefined) return user;
    return (yield* (yield* GitHub).installationToken(grant.repo)).token;
  });

/** The commands of a push, and the whole of it to send on. */
const openPush = (request: HttpServerRequest, gzipped: boolean) =>
  bodyStream(request, Limits.maxPushBytes).pipe(
    (body) => (gzipped ? gunzip(Limits.maxPushBytes)(body) : body),
    Stream.peel(
      Sink.fold(
        () => new Uint8Array(0),
        needsMore,
        (prefix: Uint8Array, part: Uint8Array) => Effect.succeed(concat([prefix, part])),
      ),
    ),
  );

const refusedPush = (decision: Parameters<typeof pushRejection>[0]) => {
  const rejection = pushRejection(decision);
  return HttpServerResponse.uint8Array(rejection.body, {
    status: rejection.status,
    contentType: rejection.contentType,
    headers: { "cache-control": "no-store" },
  });
};

export const handleGit = (request: HttpServerRequest) =>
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
    const grant = yield* (yield* Sessions).get(SessionKey.make(route.sessionKey)).authorize(token);
    if (!grant) return unauthorized();
    if (!sameRepo(route, grant.repo)) {
      return text(403, rejectionBody(`this session may only access ${grant.repo.owner}/${grant.repo.name}`));
    }

    const headers = requestHeaders(request);
    const github = yield* GitHub;
    const app = yield* GitHubApp;
    const send = (body: Forwarded["body"], inflated = false) =>
      Effect.gen(function* () {
        const realToken = yield* upstreamToken(grant);
        const answer = yield* forward({
          method,
          url: `${github.gitRemote(grant.repo)}/${route.suffix}${url.search}`,
          headers: upstreamGitHeaders(headers, basicAuthorization("x-access-token", realToken), inflated),
          body,
        });
        if (answer.status === 401) yield* app.rejected(realToken);
        return answer;
      });

    if (method === "GET") return yield* send(undefined);
    if (service === "git-upload-pack") return yield* send(yield* readBody(request, MAX_FETCH_BYTES));

    if (!grant.push) return text(403, rejectionBody(`agent ${grant.agent} may not push`));
    const gzipped = headers.get("content-encoding")?.toLowerCase() === "gzip";
    const [prefix, rest] = yield* openPush(request, gzipped);
    // Before a large push git asks whether it may: a lone flush, nothing to inspect.
    if (isFlush(prefix)) {
      const more = yield* rest.pipe(Stream.filter((part) => part.length > 0), Stream.runHead);
      if (Option.isNone(more)) return HttpServerResponse.empty({ status: 200, headers: { "cache-control": "no-store" } });
    }
    const decision = decidePush(prefix, grant.branch);
    if (!decision.ok) {
      yield* Effect.logWarning(`git push rejected for ${route.sessionKey}: ${decision.reason}`);
      return refusedPush(decision);
    }
    // The branch's write lease: only its current holder pushes, and only over the head the lease knows (CAS).
    const leased = yield* (yield* BranchLeaseStore)
      .authorizePush(
        { repo: grant.repo, branch: grant.branch, holder: grant.sessionKey, generation: grant.leaseGeneration },
        decision.updates,
      )
      .pipe(Effect.catchTag("LeaseUnavailable", (error) => Effect.succeed({ ok: false as const, reason: `write lease unavailable: ${error.message}` })));
    if (!leased.ok) {
      yield* Effect.logWarning(`git push refused by the write lease for ${route.sessionKey}: ${leased.reason}`);
      return refusedPush({
        ok: false,
        reason: leased.reason,
        request: { capabilities: decision.capabilities, refs: decision.updates.map((update) => ({ ref: update.ref, rejection: leased.reason })) },
      });
    }
    // The upstream's failure only says that the body broke off.
    const broken = yield* Ref.make(Option.none<BodyTooLarge | BodyUnreadable>());
    const body = Stream.concat(Stream.succeed(prefix), rest).pipe(Stream.tapError((error) => Ref.set(broken, Option.some(error))));
    return yield* send(body, gzipped).pipe(
      Effect.catchTag("UpstreamError", (error) =>
        Ref.get(broken).pipe(Effect.flatMap((cause) => Effect.fail(Option.getOrElse(cause, () => error)))),
      ),
    );
  }).pipe(
    // The body is read for as long as the upstream's answer is awaited.
    Effect.scoped,
    Effect.catchTags({
      BodyTooLarge: () => Effect.succeed(tooLarge),
      BodyUnreadable: () => Effect.succeed(text(400, rejectionBody("the request body broke off"))),
    }),
    Effect.catch((error) =>
      Effect.logError("git proxy failed", error).pipe(Effect.as(text(502, rejectionBody("upstream unavailable")))),
    ),
  );
