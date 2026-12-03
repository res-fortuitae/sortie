/** The App's own identity: its JWT, its installation tokens, its bot account. */
import { firstSuccess, makeCompletedCache } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { GitHubSettings } from "./Config.ts";
import { GitHubError } from "./Errors.ts";
import { importAppKey, signAppJwt } from "./Jwt.ts";
import { authorized, makeTransport, repoPath, type Transport, trimSlash } from "./Transport.ts";

/** Installation tokens are minted anew this long before they expire. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const BOT_FRESH_MS = 24 * 60 * 60 * 1000;
/** Tokens remembered at most. */
const TOKEN_CACHE_CAPACITY = 200;

export type TokenPermissions = Readonly<Record<string, "read" | "write">>;

/** What a token is for: one repository, and only these permissions. */
export type TokenScope =
  | { readonly _tag: "Named"; readonly owner: string; readonly name: string; readonly permissions: TokenPermissions }
  | {
      readonly _tag: "Installed";
      readonly installationId: number;
      readonly repositoryId: number;
      readonly permissions: TokenPermissions;
    };

export interface InstallationToken {
  readonly token: string;
  /** Epoch ms. */
  readonly expiresAt: number;
}

export interface BotAccount {
  readonly id: number;
  readonly login: string;
}

export class GitHubApp extends Context.Service<
  GitHubApp,
  {
    readonly settings: GitHubSettings;
    readonly transport: Transport;
    /** Cached until shortly before it expires. Callers that overlap each mint one: none waits for another. */
    readonly token: (scope: TokenScope) => Effect.Effect<InstallationToken, GitHubError>;
    /** GitHub refused this token: the next caller gets a new one. Other people's tokens are not known here. */
    readonly rejected: (token: string) => Effect.Effect<void>;
    /** The App's bot account, the same in every repository. */
    readonly bot: (scope: TokenScope) => Effect.Effect<BotAccount, GitHubError>;
  }
>()("@sortie/github/GitHubApp") {}

const Installation = Schema.Struct({ id: Schema.Int });
const Issued = Schema.Struct({ token: Schema.String, expires_at: Schema.DateTimeUtcFromString });
const Bot = Schema.Struct({ id: Schema.Int, login: Schema.String });

const scopeKey = (scope: TokenScope): string =>
  JSON.stringify([
    ...(scope._tag === "Named" ? [scope.owner, scope.name] : [scope.installationId, scope.repositoryId]),
    Object.entries(scope.permissions).toSorted(([a], [b]) => (a < b ? -1 : 1)),
  ]);

export const layerGitHubApp = (settings: GitHubSettings): Layer.Layer<GitHubApp, never, HttpClient.HttpClient> =>
  Layer.effect(
    GitHubApp,
    Effect.gen(function* () {
      const transport = yield* makeTransport(settings);
      const api = trimSlash(settings.apiUrl);

      const key = yield* firstSuccess(importAppKey(Redacted.value(settings.privateKey)));
      const jwt = Effect.gen(function* () {
        return yield* signAppJwt(yield* key, settings.appId, yield* Clock.currentTimeMillis);
      });

      const installationOf = (scope: TokenScope) =>
        scope._tag === "Installed"
          ? Effect.succeed(scope.installationId)
          : Effect.gen(function* () {
              const request = HttpClientRequest.get(`${api}${repoPath(scope)}/installation`).pipe(authorized(yield* jwt));
              return yield* transport.call("installationToken", Installation, request);
            }).pipe(
              Effect.map(({ id }) => id),
              Effect.mapError((error) =>
                error.status === 404
                  ? new GitHubError({
                      operation: error.operation,
                      kind: error.kind,
                      status: 404,
                      message: `GitHub App ${settings.appSlug} is not installed on ${scope.owner}/${scope.name}`,
                    })
                  : error,
              ),
            );

      const mint = (scope: TokenScope): Effect.Effect<InstallationToken, GitHubError> =>
        Effect.gen(function* () {
          const id = yield* installationOf(scope);
          const request = HttpClientRequest.post(`${api}/app/installations/${id}/access_tokens`).pipe(
            authorized(yield* jwt),
            HttpClientRequest.bodyJsonUnsafe({
              ...(scope._tag === "Installed" ? { repository_ids: [scope.repositoryId] } : { repositories: [scope.name] }),
              permissions: scope.permissions,
            }),
          );
          const issued = yield* transport.call("installationToken", Issued, request);
          return { token: issued.token, expiresAt: DateTime.toEpochMillis(issued.expires_at) };
        });

      const tokens = yield* makeCompletedCache({
        capacity: TOKEN_CACHE_CAPACITY,
        keyOf: scopeKey,
        lookup: mint,
        freshUntil: ({ expiresAt }) => expiresAt - TOKEN_REFRESH_MARGIN_MS,
      });
      const token = tokens.get;
      const rejected = (refused: string) => tokens.forget((cached) => cached.token === refused);

      const login = `${settings.appSlug}[bot]`;
      const bots = yield* makeCompletedCache({
        capacity: TOKEN_CACHE_CAPACITY,
        keyOf: scopeKey,
        lookup: (scope: TokenScope) =>
          Effect.gen(function* () {
            const { token: bearer } = yield* token(scope);
            const request = HttpClientRequest.get(`${api}/users/${encodeURIComponent(login)}`).pipe(authorized(bearer));
            return yield* transport.call("botAccount", Bot, request).pipe(
              Effect.tapError((error) => (error.kind === "unauthorized" ? rejected(bearer) : Effect.void)),
            );
          }),
        freshUntil: (_bot, now) => now + BOT_FRESH_MS,
      });

      return GitHubApp.of({ settings, transport, token, rejected, bot: bots.get });
    }),
  );
