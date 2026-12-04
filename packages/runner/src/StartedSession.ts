/** The accepted `StartRequest`, and what is derived from it alone. */
import type { StartRequest } from "@sortie/core";
import * as Context from "effect/Context";
import * as Redacted from "effect/Redacted";

export class StartedSession extends Context.Service<StartedSession, StartRequest>()("@sortie/runner/StartedSession") {}

/** `Authorization` header value for the git proxy. */
export const basicAuthHeader = (token: string): string => `Basic ${btoa(`x-access-token:${token}`)}`;

/** Every spelling of a credential this runner holds. */
export const sessionSecrets = (request: StartRequest): ReadonlyArray<string> => {
  const bearer = Redacted.value(request.sessionToken);
  const { auth } = request.agent;
  return [
    bearer,
    basicAuthHeader(bearer).slice("Basic ".length),
    ...(auth._tag === "boat" ? [] : [auth._tag === "oauth" ? Redacted.value(auth.token) : Redacted.value(auth.key)]),
  ];
};

export const redactText =
  (secrets: ReadonlyArray<string>) =>
  (text: string): string =>
    [...secrets]
      .sort((a, b) => b.length - a.length)
      .reduce((out, secret) => (secret.length === 0 ? out : out.replaceAll(secret, "***")), text);

/** Redact every string inside a JSON-like value. */
export const redactDeep =
  (secrets: ReadonlyArray<string>) =>
  (value: unknown): unknown => {
    const text = redactText(secrets);
    const walk = (node: unknown): unknown => {
      if (typeof node === "string") return text(node);
      if (Array.isArray(node)) return node.map(walk);
      if (typeof node === "object" && node !== null) {
        return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, walk(item)]));
      }
      return node;
    };
    return walk(value);
  };
