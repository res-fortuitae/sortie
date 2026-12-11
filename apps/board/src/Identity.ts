/**
 * Who may act. The private listener is reachable only through Tailscale Serve on loopback, which replaces any
 * `Tailscale-User-Login` header a caller sent with the login it verified. Only the configured owner login is let
 * in; a user-selected Board profile never authorizes anything.
 */
import type { MessageView } from "@vercel/board";
import type { Authenticate, HostPrincipal } from "@vercel/board/access";
import { LOGIN } from "./Config.ts";

export const MOUNT = "/api/board";
export const UI_BASE = "/ui";

export interface OwnerPolicy {
  readonly ownerLogin: string;
  readonly privateHost: string;
  readonly privateUrl: string;
}

export const tailscaleLogin = (header: string | null): string | null => {
  const login = (header ?? "").trim().toLowerCase();
  return LOGIN.test(login) ? login : null;
};

export type Gate = { readonly ok: true; readonly login: string } | { readonly ok: false; readonly status: 401 | 403 | 421; readonly reason: string };

/**
 * Every request to the private listener. Host must be Tailscale's name for it (a loopback caller can choose any
 * Host, so this is defense in depth, not authentication); the login must be the owner's; browsers must be on
 * the listener's own origin so another site's page cannot act as the owner.
 */
export const gatePrivate = (policy: OwnerPolicy, headers: Headers): Gate => {
  const host = (headers.get("host") ?? "").toLowerCase();
  if (host !== policy.privateHost) return { ok: false, status: 421, reason: "misdirected" };
  const login = tailscaleLogin(headers.get("tailscale-user-login"));
  if (login === null) return { ok: false, status: 401, reason: "no tailscale identity" };
  if (login !== policy.ownerLogin) return { ok: false, status: 403, reason: "not the owner" };
  const site = headers.get("sec-fetch-site");
  const origin = headers.get("origin");
  if ((site !== null && site !== "same-origin" && site !== "none") || (origin !== null && origin !== policy.privateUrl)) {
    return { ok: false, status: 403, reason: "cross-site" };
  }
  return { ok: true, login };
};

/** Board's verifier: no bearer tokens are accepted at all; the owner's Tailscale login is the only caller. */
export const ownerAuthenticate = (policy: OwnerPolicy): Authenticate => (request) => {
  if (request.credential !== null) return new Response(JSON.stringify({ error: { code: "unauthorized", message: "tokens are not accepted here" } }), { status: 401, headers: { "content-type": "application/json" } });
  const login = tailscaleLogin(request.headers.get("tailscale-user-login"));
  if (login !== policy.ownerLogin) return null;
  const principal: HostPrincipal = { id: `tailscale:user:${login}`, kind: "person", handle: login.slice(0, login.indexOf("@")) };
  return principal;
};

/**
 * Whether a Board message is the owner's own words: written on the board (not imported by a sync), by an exact
 * owner actor, with no profile. An agent acting through the owner's principal (`…+claude`) is not the owner.
 */
export const isOwnerMessage = (owners: ReadonlySet<string>, message: Pick<MessageView, "by" | "from" | "deleted">): boolean =>
  !message.deleted && message.from === null && message.by.profile === null && owners.has(message.by.actor) && owners.has(message.by.principal);
