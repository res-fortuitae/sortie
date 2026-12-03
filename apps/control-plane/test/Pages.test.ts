import { type InstallFlow, IntegrationError, Integrations, makeIntegrations, SessionKey } from "@sortie/core";
import { GitHubError, type GitHub } from "@sortie/github";
import { describe, expect, test } from "bun:test";
import { answer, webRequest } from "@sortie/testing";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { AdminPassword, layerInstallPolicy, layerPublicOrigin } from "../src/Config.ts";
import { InstallFlows } from "../src/InstallFlows.ts";
import * as Links from "../src/Links.ts";
import { handlePages, type PageServices } from "../src/Pages.ts";
import { ObjectUnreachable, Sessions, Tenants } from "../src/Rpc.ts";
import { ENCRYPTION_KEY, layerGitHubOf, layerKey, layerTenantsMemory, sessionRpc } from "./Harness.ts";

const SECRET = Redacted.value(ENCRYPTION_KEY);
const ORIGIN = "https://sortie.test";
const API_KEY = `sk-ant-api03-${"a".repeat(30)}`;
const OWNER = { password: "pw" };

const flow = (tenantId: string): InstallFlow => ({
  authorizeUrl: ({ redirectUri, state }) => `https://linear.test/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`,
  complete: ({ code }) =>
    code === "good"
      ? Effect.succeed({ tenantId, tenantName: "<Acme>", grant: { accessToken: "lin" } })
      : Effect.fail(new IntegrationError({ integration: "linear", message: "bad code" })),
  refresh: () => Effect.fail(new IntegrationError({ integration: "linear", message: "unused" })),
});

interface Options {
  readonly organizations?: ReadonlyArray<string>;
  readonly admin?: boolean;
  readonly github?: Partial<GitHub["Service"]>;
  readonly unreachable?: boolean;
}

const play = <A, E>(effect: Effect.Effect<A, E, PageServices | Resumed>, { organizations = ["org"], admin = true, github = {}, unreachable = false }: Options = {}) =>
  Effect.gen(function* () {
    const resumed = yield* Ref.make<ReadonlyArray<string>>([]);
    const integration = {
      id: "linear",
      decode: () => Effect.succeed([]),
      acknowledge: () => Effect.void,
      reporter: () => ({ thought: none, action: none, response: none, error: none, requestAuth: none, addLink: none }),
    };
    return yield* effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          layerKey,
          layerTenantsMemory,
          layerPublicOrigin(Option.none()),
          layerGitHubOf(github),
          layerInstallPolicy({ linear: { organizationIds: organizations, userIds: [] } }),
          Layer.succeed(AdminPassword, { password: admin ? Option.some(Redacted.make("pw")) : Option.none() }),
          Layer.succeed(Integrations, makeIntegrations([integration])),
          Layer.succeed(InstallFlows, { get: (source) => (source === "linear" ? flow("org") : undefined) }),
          Layer.succeed(Sessions, {
            get: (key) =>
              sessionRpc({
                resume: () =>
                  unreachable
                    ? Effect.fail(new ObjectUnreachable({ object: "session", method: "resume" }))
                    : Ref.update(resumed, (all) => [...all, key]).pipe(Effect.as(null)),
              }),
          }),
          Layer.succeed(Resumed, { keys: Ref.get(resumed) }),
        ),
      ),
    );
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

const none = () => Effect.void;

class Resumed extends Context.Service<Resumed, { readonly keys: Effect.Effect<ReadonlyArray<string>> }>()("test/Resumed") {}

const page = (method: string, path: string, init: { readonly password?: string; readonly form?: Record<string, string> } = {}) =>
  answer(
    handlePages(
      webRequest(method, `${ORIGIN}${path}`, {
        headers: init.password === undefined ? {} : { authorization: `Basic ${btoa(`x:${init.password}`)}` },
        ...(init.form === undefined ? {} : { body: new URLSearchParams(init.form).toString() }),
      }),
    ),
  );

const hidden = (text: string) => /name="t" value="([^"]+)"/.exec(text)?.[1] ?? "";
const install = Effect.gen(function* () {
  const redirect = yield* page("GET", "/integrations/linear/install", OWNER);
  return new URL(redirect.headers.get("location") ?? "").searchParams.get("state") ?? "";
});
const callback = (state: string, more = "&code=good") => `/integrations/linear/callback?state=${encodeURIComponent(state)}${more}`;

describe("installing an app", () => {
  test("is the owner's alone, at every step", async () => {
    await play(
      Effect.gen(function* () {
        const state = yield* install;
        for (const [method, path] of [
          ["GET", "/integrations/linear/install"],
          ["GET", callback(state)],
          ["POST", "/integrations/linear/workspace-key"],
        ] as const) {
          const anonymous = yield* page(method, path, method === "POST" ? { form: { t: "x" } } : {});
          expect(anonymous.status).toBe(401);
          expect(anonymous.headers.get("www-authenticate")).toContain("Basic");
          expect((yield* page(method, path, { password: "wrong" })).status).toBe(401);
        }
        expect(yield* (yield* Tenants).get("linear", "org").getInstall()).toBeNull();
      }),
    );
    await play(
      Effect.gen(function* () {
        expect((yield* page("GET", "/integrations/linear/install", OWNER)).status).toBe(403);
      }),
      { admin: false },
    );
  });

  test("stores the grant and offers the workspace key", () =>
    play(
      Effect.gen(function* () {
        const tenant = (yield* Tenants).get("linear", "org");
        const done = yield* page("GET", callback(yield* install), OWNER);
        expect(done.text).toContain("&lt;Acme&gt;");
        expect(yield* tenant.getInstall()).toEqual({ grant: { accessToken: "lin" }, tenantName: "<Acme>" });

        const t = hidden(done.text);
        const submit = (form: Record<string, string>) => page("POST", "/integrations/linear/workspace-key", { ...OWNER, form: { t, ...form } });
        expect((yield* submit({ key: "short" })).text).toContain("does not look like");
        expect(yield* tenant.resolveModelKey("u")).toBeNull();
        const saved = yield* submit({ key: ` ${API_KEY} ` });
        expect(saved.text).toContain("Workspace key saved");
        expect(saved.text).not.toContain(API_KEY);
        expect(yield* tenant.resolveModelKey("u")).toEqual({ key: API_KEY, origin: "workspace" });
        expect((yield* submit({ action: "clear" })).text).toContain("removed");
        expect(yield* tenant.resolveModelKey("u")).toBeNull();
        expect((yield* submit({ t: "forged", key: API_KEY })).status).toBe(403);
        yield* TestClock.adjust(Links.ADMIN_LINK_TTL_MS + 1);
        expect((yield* submit({ key: API_KEY })).status).toBe(403);
      }),
    ));

  test("only in the owner's workspaces; an empty list is none", async () => {
    for (const organizations of [[], ["other"]]) {
      await play(
        Effect.gen(function* () {
          const refused = yield* page("GET", callback(yield* install), OWNER);
          expect(refused.status).toBe(403);
          expect(refused.text).toContain("(org)");
          expect(yield* (yield* Tenants).get("linear", "org").getInstall()).toBeNull();
        }),
        { organizations },
      );
    }
  });

  test("a wrong or expired state, a refusal and a bad code install nothing", () =>
    play(
      Effect.gen(function* () {
        const state = yield* install;
        const other = yield* Links.sign(SECRET, "install", { source: "slack", exp: 1e15 });
        const settings = yield* Links.sign(SECRET, "settings", { source: "linear", tenantId: "org", userId: "u", exp: 1e15 });
        for (const forged of ["", "x", other, settings]) {
          expect((yield* page("GET", callback(forged), OWNER)).text).toContain("expired");
        }
        expect((yield* page("GET", callback(state, "&error=access_denied"), OWNER)).text).toContain("access_denied");
        expect((yield* page("GET", callback(state, ""), OWNER)).text).toContain("Missing OAuth code");
        expect((yield* page("GET", callback(state, "&code=bad"), OWNER)).status).toBe(502);
        yield* TestClock.adjust(Links.OAUTH_STATE_TTL_MS + 1);
        expect((yield* page("GET", callback(state), OWNER)).text).toContain("expired");
        expect((yield* page("GET", "/integrations/nope/install", OWNER)).status).toBe(404);
        expect((yield* page("GET", "/integrations/linear/nope", OWNER)).status).toBe(404);
        expect(yield* (yield* Tenants).get("linear", "org").getInstall()).toBeNull();
      }),
    ));
});

const WAITING = SessionKey.make("linear_-org_-s1");
const settingsLink = (sessionKey?: SessionKey) =>
  Links.settingsUrl(SECRET, ORIGIN, {
    source: "linear",
    tenantId: "org",
    userId: "u1",
    ...(sessionKey === undefined ? {} : { sessionKey }),
  }).pipe(Effect.map((url) => new URL(url)));

describe("settings", () => {
  test("a personal key is set for the link's user, resumes the session that waits, and can be removed", () =>
    play(
      Effect.gen(function* () {
        const tenant = (yield* Tenants).get("linear", "org");
        const link = yield* settingsLink(WAITING);
        const t = link.searchParams.get("t") ?? "";
        expect((yield* page("GET", `${link.pathname}${link.search}`)).text).toContain("(not set)");
        const submit = (form: Record<string, string>) => page("POST", "/settings", { form: { t, ...form } });
        expect((yield* submit({ key: "sk-ant-oat01-aaaaaaaaaaaaaaaaaaaa" })).text).toContain("/admin");
        expect(yield* (yield* Resumed).keys).toEqual([]);
        const saved = yield* submit({ action: "set", key: API_KEY });
        expect(saved.text).toContain("Your session is starting");
        expect(saved.text).not.toContain(API_KEY);
        expect(yield* (yield* Resumed).keys).toEqual([WAITING]);
        expect(yield* tenant.resolveModelKey("u1")).toEqual({ key: API_KEY, origin: "user" });
        expect(yield* tenant.resolveModelKey("u2")).toBeNull();
        expect((yield* submit({ action: "clear" })).text).toContain("Personal key removed");
        expect(yield* tenant.resolveModelKey("u1")).toBeNull();
      }),
    ));

  test("a key is saved though nothing waits, or what waits cannot be reached", async () => {
    const save = (sessionKey?: SessionKey) =>
      Effect.gen(function* () {
        const t = (yield* settingsLink(sessionKey)).searchParams.get("t") ?? "";
        expect((yield* page("POST", "/settings", { form: { t, key: API_KEY } })).text).toContain("Key saved");
        expect(yield* (yield* Resumed).keys).toEqual([]);
      });
    await play(save());
    await play(save(WAITING), { unreachable: true });
  });

  test("needs its link, for as long as it lives", () =>
    play(
      Effect.gen(function* () {
        const link = yield* settingsLink();
        const state = yield* Links.sign(SECRET, "github", { source: "linear", tenantId: "org", userId: "u1", exp: 1e15 });
        for (const t of ["", "x", state]) {
          expect((yield* page("GET", `/settings?t=${encodeURIComponent(t)}`)).status).toBe(403);
          expect((yield* page("POST", "/settings", { form: { t, key: API_KEY } })).status).toBe(403);
        }
        yield* TestClock.adjust(Links.SETTINGS_LINK_TTL_MS + 1);
        expect((yield* page("GET", `${link.pathname}${link.search}`)).status).toBe(403);
        expect((yield* page("POST", "/settings", { form: { t: "x".repeat(20_000) } })).status).toBe(413);
        expect((yield* page("PUT", "/settings")).status).toBe(405);
      }),
    ));
});

describe("linking GitHub", () => {
  const github: Partial<GitHub["Service"]> = {
    exchangeUserCode: ({ code }) =>
      code === "good"
        ? Effect.succeed({ accessToken: "ghu" })
        : Effect.fail(new GitHubError({ operation: "exchange", kind: "invalid", message: "bad code" })),
    getAuthenticatedUser: () => Effect.succeed({ id: 1, login: "octo<", noreplyEmail: "1+octo@users.noreply.github.com" }),
  };

  test("from the settings page and back, resuming what waits; and unlinked", () =>
    play(
      Effect.gen(function* () {
        const tenant = (yield* Tenants).get("linear", "org");
        const link = yield* settingsLink(WAITING);
        const shown = yield* page("GET", `${link.pathname}${link.search}`);
        const href = /href="([^"]+authorize[^"]+)"/.exec(shown.text)?.[1]?.replace(/&amp;/g, "&") ?? "";
        const state = /state=(.+)$/.exec(href)?.[1] ?? "";
        const back = (query: string) => page("GET", `/github/callback?${query}`);
        expect((yield* back(`state=${state}&code=bad`)).status).toBe(502);
        expect((yield* back(`state=${state}`)).text).toContain("Missing OAuth code");
        expect((yield* back("state=x&code=good")).status).toBe(403);
        expect((yield* back("error=denied")).text).toContain("denied");
        expect(yield* tenant.getGitHub("u1")).toBeNull();
        const linked = yield* back(`state=${state}&code=good`);
        expect(linked.text).toContain("GitHub linked as <strong>octo&lt;</strong>");
        expect(yield* tenant.getGitHub("u1")).toMatchObject({ grant: { accessToken: "ghu" }, identity: { login: "octo<" } });
        expect(yield* (yield* Resumed).keys).toEqual([WAITING]);
        const t = hidden(linked.text);
        expect((yield* page("POST", "/settings", { form: { t, action: "unlink-github" } })).text).toContain("GitHub unlinked");
        expect(yield* tenant.getGitHub("u1")).toBeNull();
      }),
      { github },
    ));
});
