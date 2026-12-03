/** Who is the owner's browser: HTTP Basic with the admin password, any user name. */
import { Crypto } from "@sortie/core";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { AdminPassword } from "./Config.ts";
import { basicPassword } from "./GitPolicy.ts";

/** `disabled`: no password is set. */
export type AdminAccess = "granted" | "refused" | "disabled";

export const CHALLENGE = { "www-authenticate": 'Basic realm="sortie admin", charset="UTF-8"' } as const;

export const adminAccess = (request: HttpServerRequest): Effect.Effect<AdminAccess, never, AdminPassword> =>
  Effect.gen(function* () {
    const { password } = yield* AdminPassword;
    if (Option.isNone(password)) return "disabled";
    const given = basicPassword(request.headers["authorization"]);
    if (given === undefined) return "refused";
    // Hashed first, so the comparison reveals no length.
    const [a, b] = yield* Effect.all([Crypto.sha256Hex(given), Crypto.sha256Hex(Redacted.value(password.value))]);
    return Crypto.timingSafeEqual(a, b) ? "granted" : "refused";
  });
