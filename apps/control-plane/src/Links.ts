/**
 * Signed, expiring claims carried in links and OAuth `state` parameters.
 * Each token is bound to a `purpose`, so an install `state` can never be
 * replayed as a settings link and vice versa.
 */
import { Crypto } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export const SETTINGS_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
export const ADMIN_LINK_TTL_MS = 60 * 60 * 1000;
export const RESCUE_LINK_TTL_MS = 24 * 60 * 60 * 1000;

/** A user acting on their own settings (personal key, GitHub link). */
export interface UserClaims {
  readonly source: string;
  readonly tenantId: string;
  readonly userId: string;
  /** Set when the link was minted for a session waiting on credentials. */
  readonly sessionKey?: string;
  readonly exp: number;
}

/** An admin who just installed the app, allowed to set the workspace key. */
export interface AdminClaims {
  readonly source: string;
  readonly tenantId: string;
  readonly exp: number;
}

export interface InstallClaims {
  readonly source: string;
  readonly exp: number;
}

/** Download of one rescued object. */
export interface RescueClaims {
  readonly key: string;
  readonly exp: number;
}

/** Proof that an admin form was rendered for this admin. */
export interface FormClaims {
  readonly form: string;
  readonly exp: number;
}

export type Purpose = "settings" | "github" | "admin" | "install" | "rescue" | "form";

const toLinkClaims = (purpose: Purpose, claims: object): Crypto.LinkClaims => {
  const out: Record<string, string | number> = { purpose };
  for (const [key, value] of Object.entries(claims)) {
    if (typeof value === "string" || typeof value === "number") out[key] = value;
  }
  return out as Crypto.LinkClaims;
};

export const sign = (secret: string, purpose: Purpose, claims: UserClaims | AdminClaims | InstallClaims | RescueClaims | FormClaims) =>
  Crypto.signClaims(secret, toLinkClaims(purpose, claims));

const str = (claims: Crypto.LinkClaims, key: string): string | undefined => {
  const value = claims[key];
  return typeof value === "string" ? value : undefined;
};

const verifyPurpose = (secret: string, token: string, purpose: Purpose, now?: number) =>
  (now === undefined ? Clock.currentTimeMillis : Effect.succeed(now)).pipe(
    Effect.flatMap((at) => Crypto.verifyClaims(secret, token, at)),
    Effect.catchCause(() => Effect.succeed(undefined)),
    Effect.map((claims) => (claims && claims["purpose"] === purpose ? claims : undefined)),
  );

export const verifyUser = (
  secret: string,
  token: string,
  purpose: "settings" | "github",
  now?: number,
): Effect.Effect<UserClaims | undefined> =>
  verifyPurpose(secret, token, purpose, now).pipe(
    Effect.map((claims) => {
      if (!claims) return undefined;
      const source = str(claims, "source");
      const tenantId = str(claims, "tenantId");
      const userId = str(claims, "userId");
      if (!source || !tenantId || !userId) return undefined;
      const sessionKey = str(claims, "sessionKey");
      return { source, tenantId, userId, exp: claims.exp, ...(sessionKey ? { sessionKey } : {}) };
    }),
  );

export const verifyAdmin = (secret: string, token: string, now?: number): Effect.Effect<AdminClaims | undefined> =>
  verifyPurpose(secret, token, "admin", now).pipe(
    Effect.map((claims) => {
      if (!claims) return undefined;
      const source = str(claims, "source");
      const tenantId = str(claims, "tenantId");
      return source && tenantId ? { source, tenantId, exp: claims.exp } : undefined;
    }),
  );

export const verifyInstall = (
  secret: string,
  token: string,
  now?: number,
): Effect.Effect<InstallClaims | undefined> =>
  verifyPurpose(secret, token, "install", now).pipe(
    Effect.map((claims) => {
      const source = claims && str(claims, "source");
      return claims && source ? { source, exp: claims.exp } : undefined;
    }),
  );

export const verifyRescue = (secret: string, token: string, now?: number): Effect.Effect<RescueClaims | undefined> =>
  verifyPurpose(secret, token, "rescue", now).pipe(
    Effect.map((claims) => {
      const key = claims && str(claims, "key");
      return claims && key ? { key, exp: claims.exp } : undefined;
    }),
  );

export const verifyForm = (secret: string, token: string, form: string, now?: number): Effect.Effect<boolean> =>
  verifyPurpose(secret, token, "form", now).pipe(
    Effect.map((claims) => claims !== undefined && str(claims, "form") === form),
  );

/** Strip a trailing slash so paths can be appended with a leading one. */
export const trimOrigin = (origin: string): string => origin.replace(/\/+$/, "");

/** `https://…/settings?t=<signed>` for a user (optionally tied to a session). */
export const settingsUrl = (
  secret: string,
  baseUrl: string,
  claims: Omit<UserClaims, "exp">,
  now?: number,
): Effect.Effect<string> =>
  (now === undefined ? Clock.currentTimeMillis : Effect.succeed(now)).pipe(
    Effect.flatMap((at) => sign(secret, "settings", { ...claims, exp: at + SETTINGS_LINK_TTL_MS })),
    Effect.map((token) => `${trimOrigin(baseUrl)}/settings?t=${encodeURIComponent(token)}`),
  );
