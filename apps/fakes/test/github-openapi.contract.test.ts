/**
 * The fake GitHub's REST responses validated against GitHub's OFFICIAL REST
 * description (vendored subset `packages/github/test/fixtures/github-openapi.subset.json`,
 * version `X-GitHub-Api-Version: 2026-03-10`), and its OAuth responses against
 * GitHub's documented shapes (`@sortie/github/testing/OAuthDocs`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadGitHubOpenApiSubset, validateResponse } from "@sortie/github/testing/OpenApi";
import * as OAuthDocs from "@sortie/github/testing/OAuthDocs";
import { git, startFakeGitHub, type FakeGitHub } from "../src/index.ts";

const doc = await loadGitHubOpenApiSubset();
let github: FakeGitHub;
let dataDir: string;

const b64url = (s: string) => btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
/** Shape-only App JWT (the fake does not verify signatures). */
const appJwt = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: "424242" }))}.sig`;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "fake-github-openapi-"));
  github = startFakeGitHub({ port: 0, hostname: "127.0.0.1", dataDir });
  await github.ready;
});
afterAll(async () => {
  await github.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const headers = (token?: string): Record<string, string> => ({
  accept: "application/vnd.github+json",
  "x-github-api-version": "2026-03-10",
  "user-agent": "contract-test",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

/** Calls the fake and asserts the response is documented + schema-valid. */
const call = async (method: "GET" | "POST", path: string, token?: string, body?: unknown) => {
  const url = new URL(path, github.url);
  const res = await fetch(url, {
    method,
    headers: { ...headers(token), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json()) as unknown;
  const errors = validateResponse(doc, method, url.pathname, res.status, json);
  expect({ op: `${method} ${url.pathname} → ${res.status}`, errors }).toEqual({
    op: `${method} ${url.pathname} → ${res.status}`,
    errors: [],
  });
  expect(res.headers.get("content-type")).toStartWith("application/json");
  return { status: res.status, json: json as Record<string, unknown> & unknown[] };
};

describe("fake GitHub REST vs official description", () => {
  let installationToken = "";
  let userToken = "";

  test("GET /repos/{owner}/{repo}/installation (200, 404)", async () => {
    const ok = await call("GET", "/repos/acme/sample/installation", appJwt);
    expect(ok.status).toBe(200);
    expect(ok.json["app_id"]).toBe(424242);
    expect((await call("GET", "/repos/acme/missing/installation", appJwt)).status).toBe(404);
  });

  test("POST /app/installations/{installation_id}/access_tokens (201, 404)", async () => {
    const { json: inst } = await call("GET", "/repos/acme/sample/installation", appJwt);
    const ok = await call("POST", `/app/installations/${String(inst["id"])}/access_tokens`, appJwt, {
      repositories: ["sample"],
      permissions: { contents: "write", pull_requests: "write" },
    });
    expect(ok.status).toBe(201);
    installationToken = ok.json["token"] as string;
    expect((await call("POST", "/app/installations/1/access_tokens", appJwt, {})).status).toBe(404);
  });

  test("OAuth: authorize + token exchange + refresh match the documented shapes", async () => {
    const authorize = await fetch(
      `${github.url}/login/oauth/authorize?client_id=Iv1.x&redirect_uri=${encodeURIComponent("http://cb.test/cb")}&state=s1`,
      { redirect: "manual" },
    );
    expect(authorize.status).toBe(302);
    const location = new URL(authorize.headers.get("location")!);
    expect(location.searchParams.get("state")).toBe("s1");
    const exchange = async (params: Record<string, string>) => {
      const res = await fetch(`${github.url}/login/oauth/access_token`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: "Iv1.x", client_secret: "s", ...params }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };
    const granted = await exchange({ code: location.searchParams.get("code")!, redirect_uri: "http://cb.test/cb" });
    expect(OAuthDocs.checkTokenResponse(granted)).toEqual([]);
    userToken = granted["access_token"] as string;

    const refreshed = await exchange({ grant_type: "refresh_token", refresh_token: granted["refresh_token"] as string });
    expect(OAuthDocs.checkTokenResponse(refreshed)).toEqual([]);
    userToken = refreshed["access_token"] as string;

    const bad = await exchange({ code: "nope" });
    const documented = OAuthDocs.ERROR_RESPONSES.find((e) => e.error === "bad_verification_code")!;
    expect(bad).toEqual({ ...documented, error_uri: `https://docs.github.com${documented.error_uri}` });
    const badClient = await fetch(`${github.url}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json" },
      body: new URLSearchParams({ code: "x" }),
    }).then((r) => r.json() as Promise<Record<string, unknown>>);
    expect(Object.keys(badClient).sort()).toEqual(["error", "error_description", "error_uri"]);
    expect(badClient["error"]).toBe("incorrect_client_credentials");
  });

  test("GET /user (200 private-user, 401, 403)", async () => {
    const ok = await call("GET", "/user", userToken);
    expect(ok.json["user_view_type"]).toBe("private");
    expect((await call("GET", "/user", "ghu_bogus")).status).toBe(401);
    expect((await call("GET", "/user", installationToken)).status).toBe(403);
  });

  test("GET /users/{username} (200 public-user for bot and user, 404)", async () => {
    const bot = await call("GET", `/users/${encodeURIComponent("sortie-agent[bot]")}`);
    expect(bot.json["type"]).toBe("Bot");
    expect((await call("GET", "/users/octo-fake")).json["user_view_type"]).toBe("public");
    expect((await call("GET", "/users/nobody")).status).toBe(404);
  });

  test("pulls: POST (201, 422 duplicate, 422 bad head), GET list (200), 403", async () => {
    const work = mkdtempSync(join(tmpdir(), "fake-github-openapi-work-"));
    const remote = `${github.url}/acme/sample.git`.replace("http://", `http://x-access-token:${installationToken}@`);
    await git(["clone", remote, work]);
    await git(["checkout", "-b", "agent/contract"], { cwd: work });
    await git(["-c", "user.name=A", "-c", "user.email=a@b.c", "commit", "--allow-empty", "-m", "x"], { cwd: work });
    const push = await git(["push", "origin", "agent/contract"], { cwd: work });
    rmSync(work, { recursive: true, force: true });
    expect(push.exitCode).toBe(0);

    const created = await call("POST", "/repos/acme/sample/pulls", installationToken, {
      title: "Contract",
      head: "agent/contract",
      base: "main",
      body: "body",
      draft: true,
    });
    expect(created.status).toBe(201);
    expect(created.json["draft"]).toBe(true);
    const dup = await call("POST", "/repos/acme/sample/pulls", installationToken, {
      title: "Contract",
      head: "agent/contract",
      base: "main",
    });
    expect(dup.status).toBe(422);
    expect((await call("POST", "/repos/acme/sample/pulls", installationToken, { title: "x", head: "nope", base: "main" })).status).toBe(422);
    expect((await call("POST", "/repos/acme/sample/pulls", installationToken, { head: "agent/contract" })).status).toBe(422);

    const list = await call("GET", "/repos/acme/sample/pulls?head=acme:agent/contract&state=open", installationToken);
    expect(list.status).toBe(200);
    expect(list.json.length).toBe(1);
    expect((await call("GET", "/repos/acme/sample/pulls?state=closed", userToken)).json.length).toBe(0);

    // A token for another repo of the same owner is forbidden (403 documented for POST).
    const { json: inst } = await call("GET", "/repos/acme/sample/installation", appJwt);
    const other = await call("POST", `/app/installations/${String(inst["id"])}/access_tokens`, appJwt, {
      repositories: ["other"],
    });
    const forbidden = await call("POST", "/repos/acme/sample/pulls", other.json["token"] as string, {
      title: "x",
      head: "agent/contract",
      base: "main",
    });
    expect(forbidden.status).toBe(403);
  });
});
