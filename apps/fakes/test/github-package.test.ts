/** The real `@sortie/github` layer against the fake GitHub, over fetch. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { GitHub, layerGitHubApp, layerGitHubOnApp } from "@sortie/github";
import { git, startFakeGitHub, type FakeGitHub } from "../src/index.ts";

let github: FakeGitHub;
let dataDir: string;
let privateKey: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "fake-github-pkg-"));
  github = startFakeGitHub({ port: 0, hostname: "127.0.0.1", dataDir });
  await github.ready;
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
});
afterAll(async () => {
  await github.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

test("@sortie/github works end to end against the fake", async () => {
  const layer = layerGitHubOnApp.pipe(Layer.provide(layerGitHubApp({
    appId: "1",
    appSlug: "sortie-agent",
    privateKey: Redacted.make(privateKey),
    clientId: "client",
    clientSecret: Redacted.make("secret"),
    apiUrl: github.url,
    webUrl: github.url,
    gitUrl: github.url,
  })), Layer.provide(FetchHttpClient.layer));

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const gh = yield* GitHub;
      const repo = { owner: "acme", name: "sample" };
      const { token } = yield* gh.installationToken(repo);
      const again = yield* gh.installationToken(repo);
      const defaultBranch = yield* gh.defaultBranch(repo);
      const bot = yield* gh.botIdentity({ owner: "acme", name: "sample" });

      // Push a branch with the installation token so a PR can be opened.
      const work = mkdtempSync(join(tmpdir(), "fake-github-pkg-work-"));
      const remote = gh.gitRemote(repo).replace("http://", `http://x-access-token:${token}@`);
      yield* Effect.promise(async () => {
        await git(["clone", remote, work]);
        await git(["checkout", "-b", "agent/pkg"], { cwd: work });
        await git(["-c", "user.name=A", "-c", "user.email=a@b.c", "commit", "--allow-empty", "-m", "x"], { cwd: work });
        const push = await git(["push", "origin", "agent/pkg"], { cwd: work });
        if (push.exitCode !== 0) throw new Error(push.stderr);
        rmSync(work, { recursive: true, force: true });
      });

      const before = yield* gh.findOpenPullRequest(token, { ...repo, head: "agent/pkg" });
      const pr = yield* gh.createPullRequest(token, { ...repo, head: "agent/pkg", base: "main", title: "T", body: "B", draft: false });
      const after = yield* gh.findOpenPullRequest(token, { ...repo, head: "agent/pkg" });

      // User OAuth via the fake's authorize redirect.
      const authorize = yield* Effect.promise(() =>
        fetch(gh.userAuthorizeUrl({ redirectUri: "http://w/cb", state: "s" }), { redirect: "manual" }),
      );
      const code = new URL(authorize.headers.get("location")!).searchParams.get("code")!;
      const grant = yield* gh.exchangeUserCode({ code, redirectUri: "http://w/cb" });
      const user = yield* gh.getAuthenticatedUser(grant.accessToken);
      const refreshed = yield* gh.refreshUserToken(grant.refreshToken!);
      const reuse = yield* Effect.flip(gh.refreshUserToken(grant.refreshToken!));
      return { token, again, defaultBranch, bot, before, pr, after, grant, user, refreshed, reuse };
    }).pipe(Effect.provide(layer)),
  );

  expect(result.token).toStartWith("ghs_fake_");
  expect(result.again.token).toBe(result.token);
  expect(result.defaultBranch).toBe("main");
  expect(result.bot).toEqual({ name: "sortie-agent[bot]", email: "41898282+sortie-agent[bot]@users.noreply.github.com" });
  expect(Option.isNone(result.before)).toBe(true);
  expect(result.pr.url).toBe(`${github.url}/acme/sample/pull/1`);
  expect(result.pr.created).toBe(true);
  expect(Option.map(result.after, ({ number, url }) => ({ number, url }))).toEqual(Option.some({ number: result.pr.number, url: result.pr.url }));
  expect(result.user.noreplyEmail).toBe("1001+octo-fake@users.noreply.github.com");
  expect(result.refreshed.accessToken).not.toBe(result.grant.accessToken);
  expect(result.reuse.message).toContain("bad_refresh_token");
});
