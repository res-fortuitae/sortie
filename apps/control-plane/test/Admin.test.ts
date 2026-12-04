import { CLAUDE_CREDENTIAL, CredentialCooldowns, CredentialVault } from "@sortie/core";
import { answer, layerCredentialCooldownsMemory, layerCredentialVaultMemory, webRequest } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { handleAdmin, parseTokenForm } from "../src/Admin.ts";
import { BoatKey } from "../src/BoatKey.ts";
import { AdminPassword } from "../src/Config.ts";
import { layerKey } from "./Harness.ts";

const DAY = 86_400_000;
const token = `sk-ant-oat01-${"a".repeat(40)}`;

interface CallOptions {
  readonly password?: string;
  readonly form?: Record<string, string>;
  readonly configured?: boolean;
  readonly boatKeyExpiresAt?: number;
}

const call = (method: string, options: CallOptions = {}) =>
  handleAdmin(
    webRequest(method, "https://sortie.test/admin", {
      headers: options.password === undefined ? {} : { authorization: `Basic ${btoa(`owner:${options.password}`)}` },
      ...(options.form === undefined ? {} : { body: new URLSearchParams(options.form).toString() }),
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerKey,
        Layer.succeed(AdminPassword, {
          password: options.configured === false ? Option.none() : Option.some(Redacted.make("pw:with:colons")),
        }),
        Layer.succeed(BoatKey, { expiresAt: Option.fromNullishOr(options.boatKeyExpiresAt) }),
      ),
    ),
    answer,
  );

const run = <A, E>(effect: Effect.Effect<A, E, CredentialVault | CredentialCooldowns>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Layer.mergeAll(layerCredentialVaultMemory(), layerCredentialCooldownsMemory)),
      Effect.provide(TestClock.layer()),
    ),
  );
const password = "pw:with:colons";
const csrfOf = (text: string) => /name="csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";

describe("/admin", () => {
  test("does not exist without a password, and needs the right one", () =>
    run(
      Effect.gen(function* () {
        expect((yield* call("GET", { configured: false, password })).status).toBe(404);
        expect((yield* call("GET")).status).toBe(401);
        expect((yield* call("GET", { password: "pw" })).status).toBe(401);
        expect((yield* call("GET", { password })).text).toContain("No token is stored");
      }),
    ));

  test("stores a token with its expiry, ends the old one's cooldown, warns, and never shows it", () =>
    run(
      Effect.gen(function* () {
        const cooldowns = yield* CredentialCooldowns;
        yield* cooldowns.extend(CLAUDE_CREDENTIAL, { until: 10 * DAY, reason: "x" });
        const csrf = csrfOf((yield* call("GET", { password })).text);
        expect((yield* call("POST", { password, form: { token, csrf: "x" } })).status).toBe(403);
        const saved = yield* call("POST", { password, form: { token, csrf, label: "<b>", expires: "1970-03-01" } });
        expect(saved.text).toContain("Token saved");
        expect(saved.text).toContain("&lt;b&gt;");
        expect(saved.text).not.toContain(token);
        expect(yield* cooldowns.get(CLAUDE_CREDENTIAL)).toEqual(Option.none());
        expect((yield* (yield* CredentialVault).claudeToken).expiresAt).toBe(59 * DAY);
        yield* TestClock.adjust("40 days");
        expect((yield* call("GET", { password })).text).toContain("expires in 19 day(s)");
        yield* TestClock.adjust("30 days");
        expect((yield* call("GET", { password })).text).toContain("The token expired on 1970-03-01");
        const again = csrfOf((yield* call("GET", { password })).text);
        expect((yield* call("POST", { password, form: { csrf: again, action: "clear" } })).text).toContain("Token removed");
      }),
    ));

  test("the owner may end a cooldown, and only with the form", () =>
    run(
      Effect.gen(function* () {
        const cooldowns = yield* CredentialCooldowns;
        expect((yield* call("GET", { password })).text).not.toContain("clear-cooldown");
        yield* cooldowns.extend(CLAUDE_CREDENTIAL, { until: 10 * DAY, reason: "five_hour" });
        const shown = yield* call("GET", { password });
        expect(shown.text).toContain("until 1970-01-11T00:00:00.000Z (five_hour)");
        const form = { csrf: csrfOf(shown.text), action: "clear-cooldown" };
        expect((yield* call("POST", { password, form: { ...form, csrf: "" } })).status).toBe(403);
        expect(Option.isSome(yield* cooldowns.get(CLAUDE_CREDENTIAL))).toBe(true);
        expect((yield* call("POST", { password, form })).text).toContain("no longer wait");
        expect(yield* cooldowns.get(CLAUDE_CREDENTIAL)).toEqual(Option.none());
      }),
    ));

  test("a form is read up to its limit", () =>
    run(
      Effect.gen(function* () {
        expect((yield* call("POST", { password, form: { token: "x".repeat(20_000) } })).status).toBe(413);
        expect((yield* call("POST", { form: { token: "x".repeat(20_000) } })).status).toBe(401);
      }),
    ));

  test("warns before the Boat key expires", () =>
    run(
      Effect.gen(function* () {
        const at = (days: number) => call("GET", { password, boatKeyExpiresAt: days * DAY }).pipe(Effect.map(({ text }) => text));
        expect(yield* at(15)).not.toContain("Boat key");
        expect(yield* at(14)).toContain("Boat key expires on 1970-01-15");
        yield* TestClock.adjust("20 days");
        expect(yield* at(15)).toContain("Boat key expired on 1970-01-16");
      }),
    ));

  test("refuses anything that is not a subscription token with a future expiry", () => {
    const parse = (form: Record<string, string>) => parseTokenForm(new URLSearchParams(form), 1000);
    expect(parse({ token: `sk-ant-api03-${"a".repeat(40)}` })._tag).toBe("Invalid");
    expect(parse({ token, expires: "soon" })._tag).toBe("Invalid");
    expect(parse({ token, expires: "1970-01-01" })._tag).toBe("Invalid");
    expect(parse({ token })).toMatchObject({ _tag: "Set", expiresAt: 1000 + 365 * DAY });
  });
});
